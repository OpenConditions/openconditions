import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { compare, recovery, watch } from "../qualify-capacity.js";

/** A short run of the whole harness: what it measures here says nothing of any hardware. */

let db: TestDatabase;
let sql: postgres.Sql;
let out: string;
beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
  out = mkdtempSync(join(tmpdir(), "oc-capacity-"));
  await sql`INSERT INTO conditions.instance_state (revision) VALUES (1)`;
  await sql`INSERT INTO conditions.feed_setting (source_id) VALUES ('nl-test-flow')`;
  await sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, operator, license,
      attribution, cadence_sec, freshness_window_sec)
    VALUES ('nl-test-flow', 'roads', 'datex2-measured', 'flow', 'bulk', 'authoritative', 'test',
      'CC0-1.0', 'Test', 60, 300)`;
  await sql`
    INSERT INTO conditions.source_approval (source_id, review, reviewed, execution, schedule)
    VALUES ('nl-test-flow', 'r', '{}', 'x', 's')`;
  await sql`INSERT INTO conditions.source_publication (source_id, version) VALUES ('nl-test-flow', 7)`;
}, 120_000);
afterAll(async () => {
  await db?.close();
  rmSync(out, { recursive: true, force: true });
}, 30_000);

const poll = (bytes: number) => sql`
  INSERT INTO conditions.source_poll_attempt (source, attempted_at, finished_at, outcome,
    network_validated, published, requests, received_bytes, wal_bytes)
  VALUES ('nl-test-flow', now(), now(), 'changed', true, true, 1, ${bytes}, ${bytes * 3})`;

describe("the capacity harness", () => {
  test("watches two windows and holds them against each other, layer by layer", async () => {
    const meter = join(out, "device");
    const said: string[] = [];
    const say = (line: string) => void said.push(line);
    const run = async (name: string, polls: number, written: number) => {
      writeFileSync(meter, "1000");
      const watching = watch(sql, {
        name,
        out,
        ms: 700,
        everyMs: 250,
        deviceBytesFile: meter,
        say,
      });
      // Its first look dates the window: what ran before that is none of its work.
      await vi.waitFor(() => expect(said.join("\n")).toContain(`watching ${name} until`));
      for (let i = 0; i < polls; i++) await poll(1000);
      await sql`SELECT pg_stat_force_next_flush()`;
      writeFileSync(meter, String(1000 + written));
      return watching;
    };
    const idle = await run("idle", 0, 1000);
    const baseline = await run("baseline", 20, 901_000);
    await run("candidate", 20, 451_000);
    expect(idle.work).toEqual([]);
    expect(baseline).toMatchObject({
      broken: [],
      deviceBytes: 901_000,
      work: [{ source: "nl-test-flow", polls: 20, failed: 0, requests: 20, receivedBytes: 20_000 }],
    });
    expect(baseline.walBytes).toBeGreaterThan(0);
    expect(baseline.writes["bookkeeping"]?.inserts).toBeGreaterThanOrEqual(20);

    said.length = 0;
    const names = { baseline: "baseline", candidate: "candidate", idle: "idle" };
    const matched = compare(out, names, say);
    const text = said.join("\n");
    expect(text).toContain("| Device, everything on it |");
    expect(text).toContain("| Database container | not measured | not measured | |");
    expect(text).toMatch(/--limit device-factor=\d/);
    expect(text).toContain("Never add them up");
    // Windows under a second can differ by more than a match allows; nothing else may.
    if (!matched) expect(text).toMatch(/Not a match: they are 0\.00 and 0\.00 hours long/);
    await expect(watch(sql, { name: "baseline", out, ms: 1, everyMs: 1, say })).rejects.toThrow(
      "name another window",
    );
  }, 30_000);

  test("times an unclean stop, and finds what it lost and who is not back", async () => {
    let asked = 0;
    const away = () => asked > 3 && asked <= 6;
    const connect = () => {
      asked += 1;
      if (away()) {
        const gone = () => Promise.reject(new Error("connection refused"));
        return Object.assign(gone, { unsafe: gone, end: async () => {} }) as never;
      }
      // Right after it answered again and told the time.
      if (asked === 9) void poll(10).execute();
      return new Proxy(sql, {
        get: (target, name) => (name === "end" ? async () => {} : Reflect.get(target, name)),
      });
    };
    const result = await recovery(connect, { timeoutMs: 5_000, everyMs: 30, say: () => {} });
    expect(result).toMatchObject({ lost: [], missing: [] });
    expect(result.databaseAwayMs).toBeGreaterThan(20);
    expect(Object.keys(result.sourcesMs)).toEqual(["nl-test-flow"]);
  }, 30_000);
});
