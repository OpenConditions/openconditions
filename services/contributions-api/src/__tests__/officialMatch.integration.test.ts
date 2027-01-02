import type { ReporterKey } from "@openconditions/contrib-core";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { autoCorroborateOnLanding } from "../evidence/autoCorroborate.js";
import { crossValidateAgainstFeeds } from "../evidence/crossValidate.js";
import { sweepCrossValidate, withdrawLapsedMatches } from "../evidence/crossValidateSweep.js";
import { applyExternalResolution } from "../reputation/resolve.js";
import {
  enrolledKey,
  evidenceOf,
  landAs,
  registry,
  seedCrowdReport,
  seedFeedSituation,
  situationClaim,
} from "./crowd-fixtures.integration.js";

/**
 * Only an official situation that stands confirms a report, and the report
 * rests on that confirmation no longer than the situation stands.
 */

const SOURCE = "de-autobahn-events";
const T_REPORT = "2026-07-12T08:00:00.000Z";
const T_MATCH = "2026-07-12T08:02:00.000Z";
const T_LATER = "2026-07-12T08:05:00.000Z";
const T_BACK = "2026-07-12T08:08:00.000Z";

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;
});
afterAll(async () => {
  await db?.close();
}, 30_000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.report_evidence, conditions.reporter,
    conditions.source_status CASCADE`;
});

/** What takes the official situation out of the lists, each with what brings it back. */
const lapses: [string, (id: string) => Promise<unknown>, (id: string) => Promise<unknown>][] = [
  [
    "ended",
    (id) => sql`UPDATE conditions.situation SET validity_status = 'ended' WHERE id = ${id}`,
    (id) => sql`UPDATE conditions.situation SET validity_status = 'active' WHERE id = ${id}`,
  ],
  [
    "was cancelled",
    (id) => sql`UPDATE conditions.situation SET validity_status = 'cancelled' WHERE id = ${id}`,
    (id) => sql`UPDATE conditions.situation SET validity_status = 'active' WHERE id = ${id}`,
  ],
  [
    "is past its end",
    (id) => sql`UPDATE conditions.situation SET valid_to = ${T_MATCH} WHERE id = ${id}`,
    (id) => sql`UPDATE conditions.situation SET valid_to = NULL WHERE id = ${id}`,
  ],
  [
    "expired",
    (id) => sql`UPDATE conditions.situation SET expires_at = ${T_MATCH} WHERE id = ${id}`,
    (id) => sql`UPDATE conditions.situation SET expires_at = NULL WHERE id = ${id}`,
  ],
  [
    "was withdrawn by its source",
    (id) => sql`UPDATE conditions.situation SET tombstoned_at = ${T_MATCH},
                  tombstone_reason = 'withdrawn' WHERE id = ${id}`,
    (id) => sql`UPDATE conditions.situation SET tombstoned_at = NULL, tombstone_reason = NULL
                 WHERE id = ${id}`,
  ],
  [
    "is of a source that went silent",
    () => sql`
      INSERT INTO conditions.source_status (source, accepted_finished_at,
        accepted_cadence_sec, accepted_slowest_cadence_sec, accepted_freshness_window_sec)
      VALUES (${SOURCE}, '2026-07-12T00:00:00Z', 60, 60, 900)`,
    () => sql`UPDATE conditions.source_status SET accepted_finished_at = ${T_BACK}
               WHERE source = ${SOURCE}`,
  ],
];

const confirmed = { evidence_state: "externally_resolved", routing_eligible: true };
const match = (id: string, now: string) => crossValidateAgainstFeeds(sql, registry, id, now);
const withdraw = (now = T_LATER) => withdrawLapsedMatches(sql, registry, now);

async function alphaOf(key: ReporterKey): Promise<number> {
  const [row] = await sql<{ alpha: number }[]>`
    SELECT reputation_alpha AS alpha FROM conditions.reporter WHERE key_id = ${key.keyId}`;
  return row!.alpha;
}
const ledgerOf = async (id: string) =>
  (
    await sql<{ outcome: string }[]>`
      SELECT details ->> 'outcome' AS outcome FROM conditions.report_evidence
       WHERE record_id = ${id} AND evidence_kind = 'official_match' ORDER BY occurred_at, id`
  ).map(({ outcome }) => outcome);

describe("confirming a report", () => {
  it.each(lapses)("is not for an official situation that %s", async (_, lapse) => {
    const { id } = await seedCrowdReport(sql, T_REPORT);
    await lapse(await seedFeedSituation(sql, "gone"));
    expect(await match(id, T_LATER)).toBeNull();
    expect(await evidenceOf(sql, id)).toMatchObject({ routing_eligible: false });
  });

  it("is not for an official situation that has not begun", async () => {
    const { id } = await seedCrowdReport(sql, T_REPORT);
    const official = await seedFeedSituation(sql, "planned");
    await sql`UPDATE conditions.situation SET valid_from = '2026-07-12T09:00:00Z' WHERE id = ${official}`;
    expect(await match(id, T_LATER)).toBeNull();
  });

  it("is not for an official situation of a source read from a peer", async () => {
    const { id } = await seedCrowdReport(sql, T_REPORT);
    await seedFeedSituation(sql, "own");
    await sql`INSERT INTO conditions.source_authority
        (source_id, logical_id, origin, shown_origin, shown_generation, chosen_at, chosen_by)
      VALUES (${SOURCE}, ${SOURCE}, 'peer.example.net', 'peer.example.net', 1, ${T_REPORT}, 'test')`;
    try {
      expect(await match(id, T_LATER)).toBeNull();
    } finally {
      await sql`DELETE FROM conditions.source_authority WHERE source_id = ${SOURCE}`;
    }
  });
});

describe("a report that an official situation confirmed", () => {
  async function confirmedReport() {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    const official = await seedFeedSituation(sql, "official");
    expect(await match(id, T_MATCH)).toBe(official);
    return { id, reporter, official };
  }

  it("keeps its confirmation while that situation stands", async () => {
    const { id } = await confirmedReport();
    expect(await withdraw()).toBe(0);
    expect(await evidenceOf(sql, id)).toMatchObject(confirmed);
    expect(await ledgerOf(id)).toEqual(["confirmed"]);
  });

  it.each(lapses)(
    "routes nothing once that situation %s, and does again with it",
    async (_, lapse, restore) => {
      const { id, reporter, official } = await confirmedReport();
      const alpha = await alphaOf(reporter);
      await lapse(official);
      expect(await withdraw()).toBe(1);
      // What the reporter said stands for as long as it would have without the match.
      expect(await evidenceOf(sql, id)).toMatchObject({
        evidence_state: "self_reported",
        routing_eligible: false,
        expires_at: new Date("2026-07-12T08:15:00.000Z"),
      });
      expect(await withdraw()).toBe(0);
      expect(await sweepCrossValidate(sql, registry, T_LATER)).toMatchObject({ routed: 0 });

      await restore(official);
      expect(await sweepCrossValidate(sql, registry, T_BACK)).toMatchObject({ routed: 1 });
      // Its lifetime counts from the new confirmation.
      expect(await evidenceOf(sql, id)).toMatchObject({
        ...confirmed,
        expires_at: new Date("2026-07-12T08:23:00.000Z"),
      });
      expect(await ledgerOf(id)).toEqual(["confirmed", "withdrawn", "confirmed"]);
      // One event, one lesson about the reporter.
      expect(await alphaOf(reporter)).toBe(alpha);
    },
  );

  it("is confirmed by another official situation where the first one ended", async () => {
    const { id, official } = await confirmedReport();
    await sql`UPDATE conditions.situation SET validity_status = 'ended' WHERE id = ${official}`;
    const successor = await seedFeedSituation(sql, "successor");
    expect(await withdraw()).toBe(1);
    expect(await match(id, T_LATER)).toBe(successor);
    expect(await evidenceOf(sql, id)).toMatchObject(confirmed);
    expect(await withdraw(T_BACK)).toBe(0);
  });

  it("stays confirmed by the people who saw it too", async () => {
    const { id } = await seedCrowdReport(sql, T_REPORT);
    const witness = await enrolledKey(sql, T_REPORT);
    const claim = situationClaim({ reportedAt: T_REPORT, nonce: "nonce-000000000002" });
    const second = await landAs(sql, witness, claim, T_REPORT);
    await autoCorroborateOnLanding(sql, registry, second.record.id, T_REPORT);
    const [survivor] = await sql<{ id: string }[]>`
      SELECT id FROM conditions.situation WHERE origin = 'crowd' AND tombstoned_at IS NULL`;
    expect([id, second.record.id]).toContain(survivor!.id);
    const official = await seedFeedSituation(sql, "official");
    expect(await match(survivor!.id, T_MATCH)).toBe(official);
    await sql`UPDATE conditions.situation SET validity_status = 'ended' WHERE id = ${official}`;
    expect(await withdraw()).toBe(1);
    expect(await evidenceOf(sql, survivor!.id)).toMatchObject({
      evidence_state: "corroborated",
      corroborations: 1,
      routing_eligible: false,
    });
  });

  it("goes on by a reviewer's word", async () => {
    const { id, official } = await confirmedReport();
    await applyExternalResolution(
      sql,
      registry,
      id,
      { source: "reviewer", outcome: "confirmed" },
      T_MATCH,
    );
    await sql`UPDATE conditions.situation SET validity_status = 'ended' WHERE id = ${official}`;
    expect(await withdraw()).toBe(1);
    expect(await evidenceOf(sql, id)).toMatchObject(confirmed);
    expect(await withdraw(T_BACK)).toBe(0);
  });

  it("loses the confirmation while it is disputed as well", async () => {
    const { id, official } = await confirmedReport();
    await sql`UPDATE conditions.situation SET flagged_at = ${T_MATCH} WHERE id = ${id}`;
    await sql`UPDATE conditions.situation SET validity_status = 'ended' WHERE id = ${official}`;
    expect(await withdraw()).toBe(1);
    expect(await evidenceOf(sql, id)).toMatchObject({ routing_eligible: false });
  });

  it("is published as changed when the confirmation goes", async () => {
    const { id, official } = await confirmedReport();
    const version = async () =>
      (
        await sql`SELECT publication_version::int AS v FROM conditions.situation WHERE id = ${id}`
      )[0]!["v"] as number;
    const before = await version();
    await sql`UPDATE conditions.situation SET validity_status = 'ended' WHERE id = ${official}`;
    await withdraw();
    expect(await version()).toBeGreaterThan(before);
  });
});
