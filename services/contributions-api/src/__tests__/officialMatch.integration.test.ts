import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { crossValidateAgainstFeeds } from "../evidence/crossValidate.js";
import {
  evidenceOf,
  registry,
  seedCrowdReport,
  seedFeedSituation,
} from "./crowd-fixtures.integration.js";

/** Only an official situation that stands confirms a report. */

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

const match = (id: string, now: string) => crossValidateAgainstFeeds(sql, registry, id, now);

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
