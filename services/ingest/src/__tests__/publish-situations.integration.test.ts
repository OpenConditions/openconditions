import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishSituations, writeModel } from "../pipeline/publish.js";
import { unreadOf } from "../pipeline/unread-records.js";
import { pollOf } from "./helpers/authority.js";
import { registry, situationDraft, writeSituations } from "./helpers/situations.js";

type Rec = Record<string, unknown>;

let db: TestDatabase;
let sql: postgres.Sql;

const src = { id: "nl-ndw-events", freshnessWindowSec: 900 };
const NOW = "2026-09-06T10:05:00.000Z";

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.binding_queue, conditions.source_status, conditions.source_endpoint,
    conditions.source_poll_attempt CASCADE`;
});

const effect = (id: string, kind: string, fields: Rec = {}): Rec => ({
  id,
  kind,
  v: 1,
  applicability: { kind: "all" },
  compliance: "mandatory",
  normalization: "complete",
  ...fields,
});

/** An accident split from DATEX situation G1, with the closure record CLO1 folded into it. */
const accident = (effects: Rec[]) =>
  situationDraft(
    "ACC1",
    {
      kind: "incident",
      type: "accident",
      subtype: undefined,
      groupId: "G1",
      effects,
      details: { kind: "incident", v: 1 },
    },
    "nl-ndw-events",
  );

/** One poll that cannot read the source's `records`, which may be stored under `ids`. */
async function publish(situations: Rec[], ids: readonly string[], records: readonly string[]) {
  const unread = {
    entries: records.length,
    ids: [...ids],
    unnamed: 0,
    parts: [...records],
    settled: [],
  };
  return publishSituations(sql, src, {
    situations,
    whole: true,
    ...(records.length > 0 ? { unread: unreadOf({ unread }) } : {}),
    rejected: 0,
    poll: await pollOf(sql, src, NOW),
    durationMs: 1,
    now: NOW,
    // The instance the seeded rows were written as: another's would be taken over.
    model: writeModel({ registry, instanceId: "test.local" }),
  });
}

describe("publishSituations with a record nobody can read", () => {
  const records = async () =>
    new Map(
      (
        await sql<{ id: string; record: Rec }[]>`
          SELECT source_record_id AS id, record FROM conditions.situation WHERE tombstoned_at IS NULL`
      ).map(({ id, record }) => [id, record]),
    );
  const other = (id: string, headline: string) =>
    situationDraft(id, { headline: [{ lang: "nl", text: headline }] }, "nl-ndw-events");

  it("leaves a situation whole that one of its parts is missing from, and writes the others", async () => {
    await writeSituations(sql, "nl-ndw-events", [
      accident([effect("CLO1/closure", "closure", { scope: "road" })]),
      other("B", "before"),
      other("C", "over"),
    ]);
    // CLO1 lost its location: it names its own id and its group's, neither of
    // which is the stored situation that carries its closure.
    const lost = [
      ["oc:situation:nl-ndw-events:CLO1", "oc:situation:nl-ndw-events:G1"],
      ["CLO1"],
    ] as const;
    const { summary } = await publish([accident([]), other("B", "after")], ...lost);
    expect(summary.counts.situation).toMatchObject({ updated: 1, withdrawn: 1 });
    const stored = await records();
    expect([...stored.keys()].sort()).toEqual(["ACC1", "B"]);
    expect((stored.get("ACC1")!["effects"] as Rec[]).map((e) => e["id"])).toEqual(["CLO1/closure"]);
    expect(stored.get("B")!["headline"]).toEqual([{ lang: "nl", text: "after" }]);
    const [status] =
      await sql`SELECT last_error FROM conditions.source_status WHERE source = ${src.id}`;
    expect(status!["last_error"]).toMatch(
      /^1 entry of the answer cannot be read; 1 stored situation/,
    );

    // Another version of the record that could be read has its part.
    await publish(
      [accident([effect("CLO1/closure", "closure", { scope: "carriageway" })])],
      ...lost,
    );
    expect((await records()).get("ACC1")!["effects"]).toMatchObject([{ scope: "carriageway" }]);
  });

  it("ends a message with each of its hazards, whichever else of the list may be unread", async () => {
    const stored = ["M", "M#2", "M#3", "N"];
    await writeSituations(sql, "nl-ndw-events", [
      ...stored.map((id) => other(id, "before")),
      other("K", "before"),
    ]);
    const unread = {
      entries: 1,
      ids: [],
      unnamed: 1,
      parts: [],
      settled: ["oc:situation:nl-ndw-events:M"],
    };
    await publishSituations(sql, src, {
      situations: [other("K", "after")],
      whole: true,
      unread: unreadOf({ unread }),
      rejected: 0,
      poll: await pollOf(sql, src, NOW),
      durationMs: 1,
      now: NOW,
      model: writeModel({ registry, instanceId: "test.local" }),
    });
    expect([...(await records()).keys()].sort()).toEqual(["K", "N"]);
  });

  it("leaves a record as it was whose new draft the model refuses, for as long as it is listed", async () => {
    await writeSituations(sql, "nl-ndw-events", [other("A", "before"), other("B", "before")]);
    const broken = { ...other("A", "after"), validity: { status: "no such status" } };
    for (let poll = 0; poll < 3; poll++) {
      const { summary } = await publish([broken, other("B", "after")], [], []);
      expect(summary.rejected).toHaveLength(1);
      const stored = await records();
      expect(stored.get("A")!["headline"]).toEqual([{ lang: "nl", text: "before" }]);
      expect(stored.get("A")!["freshness"]).not.toHaveProperty("expiresAt");
      expect(stored.get("B")!["headline"]).toEqual([{ lang: "nl", text: "after" }]);
    }
    // Where nothing of the answer could be stored, the poll failed, and ends only what is gone.
    const { outcome, failure } = await publish([broken], [], []);
    expect(outcome).toBe("failed");
    expect(failure).toMatch(/every situation of the answer was refused \(1\)/);
    expect([...(await records()).keys()]).toEqual(["A"]);
    await publish([other("B", "again")], [], []);
    expect([...(await records()).keys()]).toEqual(["B"]);
  });

  it("publishes when the record it could not place carried nothing stored", async () => {
    await writeSituations(sql, "nl-ndw-events", [accident([])]);
    const { summary, outcome } = await publish(
      [accident([])],
      ["oc:situation:nl-ndw-events:NEW1"],
      ["NEW1"],
    );
    expect(summary.counts.situation.unchanged).toBe(1);
    expect(outcome).toBe("changed");
  });
});

describe("publishSituations after a sweep", () => {
  it("leaves the records ended until an answer covers all of them", async () => {
    const answer = async (partial: string | undefined) => {
      await publishSituations(sql, src, {
        situations: [accident([])],
        whole: false,
        rejected: 0,
        poll: await pollOf(sql, src, NOW),
        durationMs: 1,
        now: NOW,
        model: writeModel({ registry, instanceId: "test.local" }),
        session: {
          partial,
          networkValidated: true,
          ended: [],
          accounted: true,
          begin: async () => {},
          commit: async () => {},
        },
      });
      const [row] = await sql<{ ended: string[] }[]>`
        SELECT ended FROM conditions.source_endpoint WHERE source_id = ${src.id}`;
      return row!.ended;
    };
    await answer(undefined);
    await sql`UPDATE conditions.source_endpoint SET ended = '{records}' WHERE source_id = ${src.id}`;
    expect(await answer("2 of 3 areas")).toEqual(["records"]);
    expect(await answer(undefined)).toEqual([]);
  });
});

describe("publishSituations of two records with one id", () => {
  it("stores the last, and says in the status that one was left out", async () => {
    const closed = [effect("CLO1/closure", "closure", { scope: "road" })];
    const { summary, outcome } = await publish([accident([]), accident(closed)], [], []);
    expect(outcome).toBe("changed");
    expect(summary.counts.situation.created).toBe(1);
    const [row] = await sql<{ record: Rec }[]>`
      SELECT record FROM conditions.situation WHERE id = 'oc:situation:nl-ndw-events:ACC1'`;
    expect((row!.record["effects"] as Rec[]).map((e) => e["id"])).toEqual(["CLO1/closure"]);
    const [status] = await sql`
      SELECT last_rejected, last_error FROM conditions.source_status WHERE source = ${src.id}`;
    expect(status).toEqual({ last_rejected: 1, last_error: null });
  });
});
