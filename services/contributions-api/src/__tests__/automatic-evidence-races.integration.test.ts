import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { publishCrowd } from "../crowd.js";
import { autoCorroborateOnLanding } from "../evidence/autoCorroborate.js";
import { crossValidateAgainstFeeds } from "../evidence/crossValidate.js";
import { sweepCrossValidate, sweepFederatedCrossValidate } from "../evidence/crossValidateSweep.js";
import { acceptSituation } from "../reviewer/decide.js";
import {
  enrolledKey,
  evidenceOf,
  landAs,
  registry,
  seedFeedSituation,
  seedPeerCrowdReport,
  situationClaim,
} from "./crowd-fixtures.integration.js";

const NOW = "2026-07-12T08:00:00.000Z";
const LATER = "2026-07-12T08:01:00.000Z";
let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.report_evidence, conditions.reporter CASCADE`;
});

async function report(
  at: string,
  nonce = "nonce-000000000001",
  key?: Awaited<ReturnType<typeof enrolledKey>>,
) {
  const reporter = key ?? (await enrolledKey(sql, at));
  const landed = await landAs(sql, reporter, situationClaim({ reportedAt: at, nonce }), at);
  return { id: landed.record.id, reporter };
}

// While the flag is uncommitted the matcher sees an undisputed candidate.
// Commit the flag only once the matcher has reached the write lock.
async function flagDuringMatch<T>(id: string, match: () => Promise<T>): Promise<T> {
  let pending!: Promise<T>;
  await sql.begin(async (tx) => {
    await publishCrowd(tx);
    await tx`UPDATE conditions.situation SET flagged_at = ${LATER} WHERE id = ${id}`;
    pending = match();
    await expect
      .poll(
        async () => {
          const waiting = await tx`SELECT 1 FROM pg_locks
        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
          return waiting.length;
        },
        { timeout: 5000 },
      )
      .toBe(1);
  });
  return pending;
}

it("declines an official match disputed before resolution, leaving the decision to review", async () => {
  const { id, reporter } = await report(NOW);
  await seedFeedSituation(sql, "late-dispute");
  const matched = await flagDuringMatch(id, () =>
    crossValidateAgainstFeeds(sql, registry, id, LATER),
  );
  expect(matched).toBeNull();
  expect(await evidenceOf(sql, id)).toMatchObject({
    routing_eligible: false,
    evidence_state: "self_reported",
  });
  expect(
    await sql`SELECT evidence_kind FROM conditions.report_evidence WHERE record_id = ${id}`,
  ).toEqual([{ evidence_kind: "report" }]);
  expect(
    await sql`SELECT reputation_alpha, reputation_beta FROM conditions.reporter WHERE key_id = ${reporter.keyId}`,
  ).toEqual([{ reputation_alpha: 2, reputation_beta: 2 }]);
  expect(await acceptSituation(sql, registry, id, LATER)).toMatchObject({
    code: 200,
    routingEligible: true,
  });
});

it.each(["target", "neighbour"])(
  "keeps both witnesses when the %s is disputed during matching",
  async (which) => {
    const earlier = await report(NOW);
    const later = await report(LATER);
    const flagged = which === "target" ? later : earlier;
    const merged = await flagDuringMatch(flagged.id, () =>
      autoCorroborateOnLanding(sql, registry, later.id, LATER),
    );
    expect(merged).toEqual([]);
    for (const { id } of [earlier, later]) {
      expect(await evidenceOf(sql, id)).toMatchObject({
        tombstone_reason: null,
        corroborations: 0,
        evidence_state: "self_reported",
      });
    }
  },
);

it("reports only the committed merge when the incoming report is superseded on the first pair", async () => {
  const first = await report(NOW);
  const second = await report(NOW, "nonce-000000000002", first.reporter);
  const later = await report(LATER);
  const merged = await autoCorroborateOnLanding(sql, registry, later.id, LATER);
  const confirmations = await sql`SELECT record_id FROM conditions.report_evidence
    WHERE evidence_kind = 'confirm' AND details->>'merged' = ${later.id}`;
  expect(confirmations).toHaveLength(1);
  expect([first.id, second.id]).toContain(confirmations[0]?.["record_id"]);
  expect(merged).toEqual([confirmations[0]?.["record_id"]]);
});

it("advances independent local and peer batches past failures and misses, then wraps", async () => {
  await report(NOW);
  await report(NOW);
  await seedPeerCrowdReport(sql, "batch-a");
  await seedPeerCrowdReport(sql, "batch-b");
  const local = await sql<{ id: string }[]>`SELECT id FROM conditions.situation
    WHERE record #>> '{provenance,reporter,keyId}' IS NOT NULL ORDER BY id`;
  const peer = await sql<{ id: string }[]>`SELECT id FROM conditions.situation
    WHERE record #>> '{provenance,reporter,keyId}' IS NULL ORDER BY id`;
  const seen: string[] = [];
  const deps = {
    maxBatch: 1,
    crossValidateAgainstFeeds: async (
      _db: postgres.Sql,
      _registry: typeof registry,
      id: string,
    ) => {
      seen.push(id);
      if (id === local[0]!.id) throw new Error("unavailable");
      return null;
    },
  };
  for (let tick = 0; tick < 3; tick++) {
    for (const sweep of [sweepCrossValidate, sweepFederatedCrossValidate]) {
      expect(await sweep(sql, registry, LATER, deps)).toEqual({ scanned: 1, routed: 0 });
    }
  }
  expect(seen).toEqual([
    local[0]!.id,
    peer[0]!.id,
    local[1]!.id,
    peer[1]!.id,
    local[0]!.id,
    peer[0]!.id,
  ]);
});
