import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LookupFn } from "@openconditions/ingest-framework";
import { eraseRecord, liftRecord } from "@openconditions/storage";
import type postgres from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { runRawCommand } from "../ops/raw.js";
import { replayRaw } from "../ops/raw-replay.js";
import { createRawArchive } from "../raw/archive.js";
import { runSource } from "./helpers/authority.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";
import { useTestSql } from "./helpers/integration-sql.js";
import { registry } from "./helpers/situations.js";

const NDW = readFileSync(
  path.resolve(
    import.meta.dirname,
    "../../../../packages/roads/src/__tests__/fixtures/ndw/actueel_beeld.xml",
  ),
);
const fakeLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const ndw = repoFeed("nl-ndw-events");
const FROM = new Date("2000-01-01T00:00:00Z");

/** How many situations the poll left live. */
async function live(): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM conditions.situation WHERE tombstoned_at IS NULL`;
  return row?.n ?? 0;
}

let sql: postgres.Sql;
let dir: string;

useTestSql((client) => {
  sql = client;
});

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "oc-replay-"));
  await sql`TRUNCATE conditions.raw_payload, conditions.source_poll_attempt,
    conditions.situation CASCADE`;
  const result = await runSource(ndw, {
    sql,
    fetch: (async () => new Response(new Uint8Array(NDW))) as unknown as typeof fetch,
    now: () => new Date().toISOString(),
    lookup: fakeLookup,
    raw: createRawArchive(sql, { dir }),
  });
  expect(result.error).toBeUndefined();
  return () => rmSync(dir, { recursive: true, force: true });
}, 60_000);

describe("raw replay", () => {
  it("re-parses an archived poll into exactly the situations it stored", async () => {
    const [poll] = (await replayRaw(sql, { feed: ndw, from: FROM, dir })).polls;
    expect(poll).toMatchObject({ unavailable: [], changed: [], created: [], gone: [] });
    expect(poll!.same).toBe(await live());
    expect(poll!.same).toBeGreaterThan(100);
  });

  it("compares a poll that outlasted its interval, over which the next ticks were skipped", async () => {
    await sql`
      INSERT INTO conditions.source_poll_attempt (source, attempted_at, finished_at, outcome, network_validated)
      SELECT source, attempted_at + interval '1 millisecond', attempted_at + interval '1 millisecond',
             'skipped_overlap', false
        FROM conditions.source_poll_attempt WHERE source = ${ndw.id}`;
    const { polls } = await replayRaw(sql, { feed: ndw, from: FROM, dir });
    expect(polls).toHaveLength(1);
    expect(polls[0]?.reason).toBeUndefined();
    expect(polls[0]?.same).toBe(await live());
  });

  it.each([
    ["au-nsw-rfs-alerts", "2026-11-07T17:13:00Z", 17],
    ["usgs-quakes", "2026-10-09T01:20:00Z", 5],
  ] as const)("replays the original roles for %s", async (id, at, n) => {
    const feed = repoFeed(id);
    const result = await runSource(feed, {
      sql,
      now: () => at,
      lookup: fakeLookup,
      raw: createRawArchive(sql, { dir }),
      fetch: async (url) => {
        const fixture =
          id === "au-nsw-rfs-alerts"
            ? "nsw-rfs-current.xml"
            : String(url).endsWith("/all_day.geojson")
              ? "usgs-all-day.geojson"
              : "usgs-all-month.geojson";
        return new Response(
          readFileSync(
            new URL(
              `../../../../packages/hazards/src/__tests__/fixtures/${fixture}`,
              import.meta.url,
            ),
            "utf8",
          ),
        );
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.inserted).toBe(n);
    const [poll] = (await replayRaw(sql, { feed, from: FROM, dir })).polls;
    expect(poll).toMatchObject({ unavailable: [], same: n, changed: [], created: [], gone: [] });
  });

  it("reports a stateful poll with no session receipts as unavailable", async () => {
    const feed = repoFeed("nz-geonet-quakes");
    await sql`UPDATE conditions.source_poll_attempt SET source = ${feed.id} WHERE source = ${ndw.id}`;
    await sql`UPDATE conditions.raw_payload SET source_id = ${feed.id} WHERE source_id = ${ndw.id}`;
    const [poll] = (await replayRaw(sql, { feed, from: FROM, dir })).polls;
    expect(poll).toMatchObject({
      reason: expect.stringMatching(/session/),
      same: 0,
      changed: [],
      created: [],
      gone: [],
    });
  });

  it("cannot replay an old payload after a lift while the file awaits removal", async () => {
    const [row] = await sql<
      { id: string }[]
    >`SELECT id FROM conditions.situation ORDER BY id LIMIT 1`;
    if (!row) throw new Error("expected situation row");
    await eraseRecord(
      sql,
      { class: "situation", id: row.id },
      {
        registry,
        instanceId: "test.local",
        now: new Date().toISOString(),
      },
    );
    await liftRecord(sql, row.id);
    const [poll] = (await replayRaw(sql, { feed: ndw, from: FROM, dir })).polls;
    expect(poll?.unavailable).toHaveLength(1);
    expect(poll?.same).toBe(0);
  });

  it("names a situation the current parser reads differently from what was stored", async () => {
    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM conditions.situation ORDER BY id LIMIT 1`;
    if (!row) throw new Error("expected situation row");
    const { id } = row;
    await sql`UPDATE conditions.situation_revision
                 SET snapshot = jsonb_set(snapshot, '{contentHash}', to_jsonb(repeat('0', 64)))
               WHERE situation_id = ${id}`;
    const [poll] = (await replayRaw(sql, { feed: ndw, from: FROM, dir })).polls;
    expect(poll).toMatchObject({ changed: [id], created: [], gone: [], same: (await live()) - 1 });
  });

  it("names a stored situation the replay no longer produces, and one it produces anew", async () => {
    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM conditions.situation ORDER BY id LIMIT 1`;
    if (!row) throw new Error("expected situation row");
    const { id } = row;
    await sql`UPDATE conditions.situation_revision
                 SET snapshot = jsonb_set(snapshot, '{id}', '"oc:situation:nl-ndw-events:renamed"')
               WHERE situation_id = ${id}`;
    const [poll] = (await replayRaw(sql, { feed: ndw, from: FROM, dir })).polls;
    expect(poll).toMatchObject({ created: [id], gone: ["oc:situation:nl-ndw-events:renamed"] });
  });

  it("does not compare an indexed file missing from this volume", async () => {
    const [poll] = (await replayRaw(sql, { feed: ndw, from: FROM, dir: path.join(dir, "absent") }))
      .polls;
    expect(poll).toMatchObject({
      reason: expect.stringMatching(/unreadable/),
      same: 0,
      changed: [],
      created: [],
      gone: [],
    });
  });

  it("reports a poll whose payload was evicted instead of diffing a part of it", async () => {
    await sql`UPDATE conditions.raw_payload SET evicted_at = now()`;
    const [poll] = (await replayRaw(sql, { feed: ndw, from: FROM, dir })).polls;
    expect(poll!.unavailable).toHaveLength(1);
    expect(poll).toMatchObject({ same: 0, changed: [], created: [], gone: [] });
  });

  it("runs from the raw command and says what it found", async () => {
    const lines: string[] = [];
    const replay = (args: string[], out: (line: string) => void = () => {}) =>
      runRawCommand(
        sql,
        ["replay", ...args],
        out,
        { OPENCONDITIONS_RAW_DIR: dir },
        undefined,
        async () => REPO_CATALOG,
      );
    const code = await replay(["nl-ndw-events", "--from", FROM.toISOString()], (l) =>
      lines.push(l),
    );
    expect(code).toBe(0);
    expect(lines).toEqual([
      expect.stringMatching(
        new RegExp(`^poll \\d+ at \\S+: ${await live()} same, 0 changed, 0 new, 0 gone$`),
      ),
    ]);
    await sql`UPDATE conditions.source_poll_attempt SET replay = NULL`;
    lines.length = 0;
    expect(await replay([ndw.id, "--from", FROM.toISOString()], (line) => lines.push(line))).toBe(
      0,
    );
    expect(lines).toEqual([
      expect.stringMatching(/: unavailable \(incomplete or changed reader inputs\)$/),
    ]);
    expect(await replay(["nope", "--from", FROM.toISOString()])).toBe(1);
    expect(await replay(["nl-ndw-events"])).toBe(2);
  });
});
