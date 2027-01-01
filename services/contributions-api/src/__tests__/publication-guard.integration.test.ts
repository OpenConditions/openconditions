import { type SubClaimType, signReport, signSubClaim } from "@openconditions/contrib-core";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
  writeSnapshot,
} from "@openconditions/storage";
import {
  createTestDatabase,
  type GuardedChange,
  type GuardedTable,
  guardPublications,
  type PublicationGuard,
  type TestDatabase,
} from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyCorroboration } from "../evidence/corroborate.js";
import { eraseRecord } from "../federation/tombstone.js";
import { landReport } from "../landing/land.js";
import { landObservationReport } from "../landing/observation.js";
import { applyExternalResolution } from "../reputation/resolve.js";
import { acceptSituation, rejectSituation } from "../reviewer/decide.js";
import { castObservationVote } from "../subclaim/observationVote.js";
import { castSubClaimVote } from "../subclaim/vote.js";
import {
  enrolledKey,
  INSTANCE,
  recompute,
  registry,
  seedFeedSituation,
  situationClaim,
} from "./crowd-fixtures.integration.js";
import { chargingPair } from "./facility-fixtures.integration.js";

/**
 * Every crowd path that changes what a reader sees, run as the
 * service runs it, under the guard and again with its stamps kept back.
 */
const NOW = "2026-10-01T07:00:00.000Z";
const LATER = "2026-10-01T07:02:00.000Z";
const SITE_SOURCE = "de-bw-mobidata-charging";
// A licence peers may be told under, so the reports have events.
const attribution = { provider: "OpenConditions contributors", license: "CC0-1.0" };
const { live } = chargingPair();

let db: TestDatabase;
let sql: postgres.Sql;
let guard: PublicationGuard;
let n = 0;
/** What the step before a guarded run leaves for it. */
let id = "";
let other = "";

const nonce = () => `guard-nonce-${String(++n).padStart(8, "0")}`;
const point = () => ({ type: "Point" as const, coordinates: [8 + n * 0.02, 49] });

async function landSituation(at = NOW, geometry = point()) {
  const key = await enrolledKey(sql, at);
  const reportedAt = new Date(Date.parse(at) - 60_000).toISOString();
  const claim = situationClaim({ geometry, reportedAt, nonce: nonce() } as never);
  const landed = await landReport(sql, registry, await signReport(registry, claim, key), {
    instanceId: INSTANCE,
    now: at,
    attribution,
  });
  return landed.record.id;
}

async function landReading() {
  const key = await enrolledKey(sql, NOW);
  const claim = {
    v: 1,
    claimClass: "observation",
    property: "charging.evse_status",
    subject: { featureId: live.feature["id"], componentKey: "262397002" },
    result: { type: "category", value: "out_of_order", vocabulary: "evse_status" },
    geometry: { type: "Point", coordinates: [8.40478, 49.00062] },
    reportedAt: new Date(Date.parse(NOW) - 60_000 + ++n * 100).toISOString(),
    nonce: nonce(),
  };
  const report = await signReport(registry, claim as never, key);
  const landed = await landObservationReport(sql, registry, report, {
    instanceId: INSTANCE,
    now: NOW,
    attribution,
  });
  return landed.record.id;
}

async function vote(cls: "situation" | "observation", claimType: SubClaimType) {
  const key = await enrolledKey(sql, NOW);
  const body = { v: 1, subject: { class: cls, id }, claimType, reportedAt: LATER, nonce: nonce() };
  const claim = await signSubClaim(body as never, key);
  const cast = cls === "situation" ? castSubClaimVote : castObservationVote;
  expect((await cast(sql, registry, id, claim, LATER)).code).toBe(200);
}

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(NOW),
  });
  await syncSources(sql, [
    {
      id: SITE_SOURCE,
      domain: "facilities",
      format: "test",
      product: "facilities",
      tier: "aggregator",
      country: "DE",
      operator: SITE_SOURCE,
      license: "CC-BY-4.0",
      attribution: SITE_SOURCE,
      restricted: false,
      cadenceSec: 300,
      freshnessWindowSec: 900,
    },
  ]);
  await writeSnapshot(
    sql,
    SITE_SOURCE,
    { features: [live.feature], observations: live.statuses },
    { registry, instanceId: INSTANCE, now: "2026-09-22T12:00:00.000Z", complete: true },
  );
  guard = await guardPublications(sql);
}, 120_000);
afterAll(async () => {
  await db?.close();
}, 30_000);

interface Path {
  name: string;
  changes: readonly GuardedTable[];
  before?: () => Promise<unknown>;
  act: () => Promise<unknown>;
}

const PATHS: Path[] = [
  { name: "a report landing", changes: ["situation"], act: () => landSituation() },
  { name: "a reading landing", changes: ["observation_latest"], act: () => landReading() },
  {
    name: "a vote that confirms a report",
    changes: ["situation"],
    before: async () => (id = await landSituation()),
    act: () => vote("situation", "confirm"),
  },
  {
    name: "a vote that negates a report",
    changes: ["situation"],
    before: async () => (id = await landSituation()),
    act: () => vote("situation", "negate"),
  },
  {
    name: "a vote on a reading",
    changes: ["observation_latest"],
    before: async () => (id = await landReading()),
    act: () => vote("observation", "confirm"),
  },
  {
    name: "a reviewer accepting a report",
    changes: ["situation"],
    before: async () => (id = await landSituation()),
    act: () => acceptSituation(sql, registry, id, LATER),
  },
  {
    name: "a reviewer rejecting a report",
    changes: ["situation"],
    before: async () => (id = await landSituation()),
    act: () => rejectSituation(sql, registry, id, LATER),
  },
  {
    name: "two reports merged into one",
    changes: ["situation"],
    before: async () => {
      const place = point();
      id = await landSituation(NOW, place);
      other = await landSituation(LATER, place);
    },
    act: () => applyCorroboration(sql, registry, id, other, "2026-10-01T07:03:00.000Z"),
  },
  {
    name: "an official reading resolving a crowd reading",
    changes: ["observation_latest"],
    before: async () => (id = await landReading()),
    act: () =>
      applyExternalResolution(
        sql,
        registry,
        { class: "observation", id },
        { source: "official", outcome: "confirmed" },
        LATER,
      ),
  },
  {
    name: "evidence recomputed on its own",
    changes: ["situation"],
    before: async () => {
      id = await landSituation();
      const key = await enrolledKey(sql, NOW);
      await sql`INSERT INTO conditions.report_evidence
        (record_class, record_id, evidence_kind, actor_key_id, occurred_at, details)
        VALUES ('situation', ${id}, 'confirm', ${key.keyId}, ${LATER}, '{}')`;
    },
    act: () => recompute(sql, id, LATER),
  },
  {
    name: "an operator's erasure",
    changes: ["situation"],
    before: async () => {
      // Each in words of its own: what says the same as an erased report is taken for it.
      const local = `erased-${++n}`;
      id = await seedFeedSituation(sql, local, { headline: [{ lang: "de", text: local }] });
    },
    act: () =>
      eraseRecord(sql, { class: "situation", id }, { registry, instanceId: INSTANCE, now: LATER }),
  },
];

const visible = (changes: readonly GuardedChange[]) => changes.filter((c) => c.shows !== "nothing");

describe("every crowd write a reader can see is published", () => {
  beforeEach(async () => {
    await sql`DELETE FROM conditions.observation_latest WHERE source_id = 'crowd'`;
  });

  it.each(PATHS)("$name", async ({ changes, before, act }) => {
    await before?.();
    const watched = await guard.watch(act);
    expect(watched.filter((c) => c.problem !== null)).toEqual([]);
    expect([...new Set(visible(watched).map((c) => c.table))]).toEqual(changes);
  });

  it.each(PATHS)("and the guard notices when it is not: $name", async (path) => {
    await path.before?.();
    const watched = await guard.without("stamps", path.act);
    expect(watched.filter((c) => c.problem !== null).map((c) => c.table)).toContain(
      path.changes[0],
    );
  });

  it("a flag, and a report whose evidence comes out as it was, take no version", async () => {
    id = await landSituation();
    const version = async () =>
      (
        await sql`SELECT version::int AS version FROM conditions.source_publication
        WHERE source_id = 'crowd'`
      )[0]!["version"];
    const before = await version();
    const watched = await guard.watch(async () => {
      await vote("situation", "flag");
      await recompute(sql, id, NOW);
    });
    expect(visible(watched)).toEqual([]);
    expect(watched.filter((c) => c.problem !== null)).toEqual([]);
    expect(await version()).toBe(before);
  });

  it("evidence that moves at one revision is an event each time, in order", async () => {
    id = await landSituation();
    await vote("situation", "confirm");
    await acceptSituation(sql, registry, id, "2026-10-01T07:04:00.000Z");
    const events = await sql`
      SELECT operation, revision, after ->> 'evidence' AS evidence
        FROM conditions.federation_outbox WHERE record_id = ${id} ORDER BY version, ordinal`;
    expect(events).toEqual([
      { operation: "create", revision: 1, evidence: "self_reported" },
      { operation: "update", revision: 1, evidence: "corroborated" },
      { operation: "update", revision: 1, evidence: "externally_resolved" },
    ]);
  });
});
