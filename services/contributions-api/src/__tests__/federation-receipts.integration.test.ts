import { schemaVersions } from "@openconditions/model";
import { sweepRecords } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ingestFederatedPage } from "../federation/inbox.js";
import {
  evidenceOf,
  feedSituationDraft,
  INSTANCE,
  PEER,
  peerRecord,
  registry,
} from "./crowd-fixtures.integration.js";

const start = Date.parse("2026-07-12T08:00:00.000Z");
const at = (hours: number) => new Date(start + hours * 3_600_000).toISOString();
const sourceId = "de-autobahn-events";
const poll = (hours: number, cadenceSec?: number) => ({
  txid: "10",
  seq: 1,
  operation: "liveness",
  sourceId,
  polledAt: at(hours),
  cadenceSec,
});

function change(local: string) {
  const sealed = peerRecord(feedSituationDraft(local), 2);
  const { originChain: _chain, ...provenance } = sealed["provenance"] as Record<string, unknown>;
  return {
    txid: "10",
    seq: 2,
    operation: "update",
    recordClass: "situation",
    recordId: sealed["id"] as string,
    record: { ...sealed, provenance },
  };
}

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.sql`TRUNCATE conditions.situation, conditions.federation_source_receipt, conditions.federation_lapsed_copy CASCADE`;
});

async function receive(hours: number, ...orderedItems: unknown[]) {
  const result = await ingestFederatedPage(
    db.sql,
    { orderedItems },
    {
      registry,
      peerInstanceId: PEER,
      localInstanceId: INSTANCE,
      peerVersions: schemaVersions(registry),
      now: at(hours),
    },
  );
  expect(result.skipped).toEqual([]);
  return result;
}

async function lapseQuietCopy() {
  const quiet = change("receipt-quiet");
  await receive(0, quiet, poll(0));
  const sweep = await sweepRecords(db.sql, {
    registry,
    instanceId: INSTANCE,
    now: at(3),
    maxAgeSec: 3600,
    historyDays: 90,
  });
  expect(sweep.lapsed).toBe(1);
  return quiet;
}

it("retains lapse markers after an old poll until the effective receipt reaches the cutoff", async () => {
  const quiet = await lapseQuietCopy();
  await receive(4, poll(0));
  expect(await evidenceOf(db.sql, quiet.recordId)).toMatchObject({ tombstone_reason: "expired" });
  expect(
    await db.sql`SELECT revision FROM conditions.federation_lapsed_copy WHERE record_id = ${quiet.recordId}`,
  ).toEqual([{ revision: 2 }]);
  // Three hours ago is just within four 45-minute polling intervals.
  await receive(4, poll(1, 2700));
  expect(await evidenceOf(db.sql, quiet.recordId)).toMatchObject({ tombstone_reason: null });
  expect(await db.sql`SELECT 1 FROM conditions.federation_lapsed_copy`).toHaveLength(0);
});

it("uses the latest poll for liveness and a mixed page's current delivery for restoration", async () => {
  const quiet = await lapseQuietCopy();
  const other = change("receipt-other");
  expect(await receive(4, poll(1), other, poll(0))).toMatchObject({ accepted: 1, liveness: 2 });
  expect(await evidenceOf(db.sql, quiet.recordId)).toMatchObject({ tombstone_reason: null });
  expect(await receive(5, other, poll(0))).toMatchObject({ stale: 1 });
  expect(
    await db.sql`SELECT last_received_at, liveness_at FROM conditions.federation_source_receipt
    WHERE source_id = ${sourceId} AND peer_instance_id = ${PEER}`,
  ).toEqual([{ last_received_at: new Date(at(5)), liveness_at: new Date(at(1)) }]);
});
