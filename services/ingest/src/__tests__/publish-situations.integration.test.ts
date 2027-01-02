import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishSituations, UnlocatableRetainedError, writeModel } from "../pipeline/publish.js";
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

async function publish(situations: Rec[], unlocatable: string[], unlocatableRecords: string[]) {
  return publishSituations(sql, src, {
    situations,
    whole: true,
    unlocatable,
    unlocatableRecords,
    rejected: 0,
    poll: await pollOf(sql, src, NOW),
    durationMs: 1,
    now: NOW,
    // The instance the seeded rows were written as: another's would be taken over.
    model: writeModel({ registry, instanceId: "test.local" }),
  });
}

describe("publishSituations unlocatable guard", () => {
  it("refuses to strip a split situation of the effects of a record it could not place", async () => {
    await writeSituations(sql, "nl-ndw-events", [
      accident([effect("CLO1/closure", "closure", { scope: "road" })]),
    ]);
    // CLO1 lost its location: it names its own id and its group's, neither of
    // which is the stored situation that carries its closure.
    await expect(
      publish(
        [accident([])],
        ["oc:situation:nl-ndw-events:CLO1", "oc:situation:nl-ndw-events:G1"],
        ["CLO1"],
      ),
    ).rejects.toBeInstanceOf(UnlocatableRetainedError);
    const [row] = await sql<{ record: Rec }[]>`
      SELECT record FROM conditions.situation WHERE id = 'oc:situation:nl-ndw-events:ACC1'`;
    expect((row!.record["effects"] as Rec[]).map((e) => e["id"])).toEqual(["CLO1/closure"]);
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
