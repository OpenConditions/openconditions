import type { ReporterKey } from "@openconditions/contrib-core";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lockCrowd } from "../crowd.js";
import { recomputeEvidence } from "../evidence/recompute.js";
import { applyExternalResolution } from "../reputation/resolve.js";
import {
  enrolledKey,
  evidenceOf,
  registry,
  seedCrowdReport,
  seedFeedSituation,
} from "./crowd-fixtures.integration.js";

const T_REPORT = "2026-07-12T08:00:00.000Z";
const T_CONFIRM = "2026-07-12T08:05:00.000Z";
const T_RESOLVE = "2026-07-12T08:10:00.000Z";

let db: TestDatabase;
let sql: postgres.Sql;
let posteriorUpdates = 0;

beforeAll(async () => {
  db = await createTestDatabase({
    pool: {
      max: 10,
      debug: (_, query) => {
        if (query.includes("UPDATE conditions.reporter") && query.includes("reputation_alpha")) {
          posteriorUpdates++;
        }
      },
    },
  });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.report_evidence, conditions.reporter CASCADE`;
});

async function addConfirm(id: string, key: ReporterKey, occurredAt: string): Promise<void> {
  await sql`
    INSERT INTO conditions.report_evidence
      (record_class, record_id, evidence_kind, actor_key_id, occurred_at, details)
    VALUES ('situation', ${id}, 'confirm', ${key.keyId}, ${occurredAt}, '{}'::jsonb)`;
}

interface ReporterRow {
  reputation_alpha: number;
  reputation_beta: number;
  corroborated_count: number;
}

async function readReporter(key: ReporterKey | string): Promise<ReporterRow> {
  const keyId = typeof key === "string" ? key : key.keyId;
  const rows = await sql<ReporterRow[]>`
    SELECT reputation_alpha, reputation_beta, corroborated_count
    FROM conditions.reporter WHERE key_id = ${keyId}`;
  expect(rows[0]).toBeDefined();
  return rows[0]!;
}

interface ExternalEvidenceRow {
  evidence_kind: string;
  source_id: string | null;
  details: Record<string, unknown>;
}

async function readExternalEvidence(id: string): Promise<ExternalEvidenceRow[]> {
  return sql<ExternalEvidenceRow[]>`
    SELECT evidence_kind, source_id, details FROM conditions.report_evidence
    WHERE record_class = 'situation' AND record_id = ${id}
      AND evidence_kind IN ('official_match', 'reviewer_accept', 'reviewer_reject')
    ORDER BY id`;
}

describe("reporter batches", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["confirmed", "1000", 1, 1, 0],
    ["rejected", "2", 2, 0, 1],
  ] as const)(
    "writes a %s outcome in batches of at most %s reporters",
    async (outcome, size, statements, alpha, beta) => {
      const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
      const first = await enrolledKey(sql, T_REPORT);
      const second = await enrolledKey(sql, T_REPORT);
      const removed = await enrolledKey(sql, T_REPORT);
      await sql`UPDATE conditions.reporter SET reputation_alpha = 1.25, reputation_beta = 4.5
                WHERE key_id = ${first.keyId}`;
      for (const key of [first, second, first, reporter, removed]) {
        await addConfirm(id, key, T_CONFIRM);
      }
      await sql`DELETE FROM conditions.reporter WHERE key_id = ${removed.keyId}`;

      vi.stubEnv("OPENCONDITIONS_DB_WRITE_BATCH_SIZE", size);
      posteriorUpdates = 0;
      const resolution = { source: "reviewer", outcome } as const;
      await applyExternalResolution(sql, registry, id, resolution, T_RESOLVE);
      await applyExternalResolution(sql, registry, id, resolution, T_RESOLVE);
      expect(posteriorUpdates).toBe(statements);
      expect(await readExternalEvidence(id)).toHaveLength(1);
      expect(await readReporter(reporter)).toEqual({
        reputation_alpha: 2 + alpha,
        reputation_beta: 2 + beta,
        corroborated_count: 0,
      });
      expect(await readReporter(first)).toEqual({
        reputation_alpha: 1.25 + alpha,
        reputation_beta: 4.5 + beta,
        corroborated_count: alpha,
      });
      expect(await readReporter(second)).toEqual({
        reputation_alpha: 2 + alpha,
        reputation_beta: 2 + beta,
        corroborated_count: alpha,
      });
    },
  );

  it("rolls back all batches and the evidence before a retry with overlapping reporters", async () => {
    const a = await seedCrowdReport(sql, T_REPORT);
    const b = await seedCrowdReport(sql, T_REPORT);
    await addConfirm(a.id, b.reporter, T_CONFIRM);
    await addConfirm(b.id, a.reporter, T_CONFIRM);
    vi.stubEnv("OPENCONDITIONS_DB_WRITE_BATCH_SIZE", "1");
    const accept = { source: "reviewer", outcome: "confirmed" } as const;
    const reject = { source: "reviewer", outcome: "rejected" } as const;
    await expect(
      sql.begin(async (tx) => {
        await lockCrowd(tx);
        await applyExternalResolution(sql, registry, a.id, accept, T_RESOLVE, tx);
        throw new Error("cancel review");
      }),
    ).rejects.toThrow("cancel review");
    expect(await readExternalEvidence(a.id)).toHaveLength(0);
    expect((await evidenceOf(sql, a.id)).routing_eligible).toBe(false);

    await Promise.all([
      applyExternalResolution(sql, registry, a.id, accept, T_RESOLVE),
      applyExternalResolution(sql, registry, b.id, reject, T_RESOLVE),
    ]);
    expect(await readReporter(a.reporter)).toEqual({
      reputation_alpha: 3,
      reputation_beta: 3,
      corroborated_count: 0,
    });
    expect(await readReporter(b.reporter)).toEqual({
      reputation_alpha: 3,
      reputation_beta: 3,
      corroborated_count: 1,
    });
  });
});

describe("applyExternalResolution — confirmed outcomes", () => {
  it("official confirmation trains the originating reporter's α and routes the report", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);

    const result = await applyExternalResolution(
      sql,
      registry,
      id,
      { source: "official", outcome: "confirmed" },
      T_RESOLVE,
    );
    expect(result).toEqual({ evidenceState: "externally_resolved", routingEligible: true });

    expect(await readReporter(reporter)).toMatchObject({ reputation_alpha: 3, reputation_beta: 2 });

    const evidence = await readExternalEvidence(id);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]!.evidence_kind).toBe("official_match");
    expect(evidence[0]!.details).toEqual({ source: "official", outcome: "confirmed" });

    expect(await evidenceOf(sql, id)).toMatchObject({
      evidence_state: "externally_resolved",
      routing_eligible: true,
    });
  }, 30_000);

  it("records the matched feed record and its source on an official confirmation", async () => {
    const { id } = await seedCrowdReport(sql, T_REPORT);
    const feed = await seedFeedSituation(sql, "rep-matched");

    await applyExternalResolution(
      sql,
      registry,
      id,
      {
        source: "official",
        outcome: "confirmed",
        matchedRecord: { class: "situation", id: feed, sourceId: "de-autobahn-events" },
      },
      T_RESOLVE,
    );

    const evidence = await readExternalEvidence(id);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]!.source_id).toBe("de-autobahn-events");
    expect(evidence[0]!.details).toEqual({
      source: "official",
      outcome: "confirmed",
      matchedRecord: { class: "situation", id: feed },
    });
  }, 30_000);
});

describe("applyExternalResolution — evidence and routing", () => {
  it.each([
    ["reviewer", "confirmed", "reviewer_accept", "externally_resolved", true],
    ["objective", "confirmed", "official_match", "externally_resolved", true],
    ["official", "rejected", "reviewer_reject", "negated", false],
    ["objective", "rejected", "reviewer_reject", "negated", false],
  ] as const)(
    "%s %s appends %s",
    async (source, outcome, kind, evidenceState, routingEligible) => {
      const { id } = await seedCrowdReport(sql, T_REPORT);
      const result = await applyExternalResolution(
        sql,
        registry,
        id,
        { source, outcome },
        T_RESOLVE,
      );
      expect(result).toEqual({ evidenceState, routingEligible });
      const evidence = await readExternalEvidence(id);
      expect(evidence).toHaveLength(1);
      expect(evidence[0]!.evidence_kind).toBe(kind);
      expect(evidence[0]!.details).toEqual({ source, outcome });
    },
    30_000,
  );
});

describe("applyExternalResolution — rejected outcomes", () => {
  it("reviewer rejection trains β and negates the report", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);

    const result = await applyExternalResolution(
      sql,
      registry,
      id,
      { source: "reviewer", outcome: "rejected" },
      T_RESOLVE,
    );
    expect(result).toEqual({ evidenceState: "negated", routingEligible: false });

    expect(await readReporter(reporter)).toMatchObject({ reputation_alpha: 2, reputation_beta: 3 });

    const evidence = await readExternalEvidence(id);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]!.evidence_kind).toBe("reviewer_reject");
    expect(evidence[0]!.details).toEqual({ source: "reviewer", outcome: "rejected" });
  }, 30_000);

  it("a rejection also trains a confirming key's β (their corroboration was wrong)", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    const confirmer = await enrolledKey(sql, T_REPORT);
    await addConfirm(id, confirmer, T_CONFIRM);

    await applyExternalResolution(
      sql,
      registry,
      id,
      { source: "reviewer", outcome: "rejected" },
      T_RESOLVE,
    );

    expect((await readReporter(reporter)).reputation_beta).toBe(3);
    expect(await readReporter(confirmer)).toEqual({
      reputation_alpha: 2,
      reputation_beta: 3,
      corroborated_count: 0,
    });
  }, 30_000);
});

describe("reputation trains ONLY on external resolution", () => {
  it("a corroboration that is never externally resolved leaves ALL posteriors untouched", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    const confirmer = await enrolledKey(sql, T_REPORT);
    await addConfirm(id, confirmer, T_CONFIRM);
    const result = await recomputeEvidence(sql, registry, id, T_CONFIRM);

    // The crowd agreement DID change the evidence state …
    expect(result).toMatchObject({ state: "corroborated", routingEligible: false });

    // … but no posterior moved: crowd agreement never trains reputation.
    const prior = { reputation_alpha: 2, reputation_beta: 2, corroborated_count: 0 };
    expect(await readReporter(reporter)).toEqual(prior);
    expect(await readReporter(confirmer)).toEqual(prior);
  }, 30_000);

  it("on a confirmed resolution the confirming key is trained, an unrelated key is not", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    const confirmer = await enrolledKey(sql, T_REPORT);
    const unrelated = await enrolledKey(sql, T_REPORT);
    await addConfirm(id, confirmer, T_CONFIRM);

    await applyExternalResolution(
      sql,
      registry,
      id,
      { source: "official", outcome: "confirmed" },
      T_RESOLVE,
    );

    expect(await readReporter(reporter)).toMatchObject({
      reputation_alpha: 3,
      corroborated_count: 0,
    });
    expect(await readReporter(confirmer)).toEqual({
      reputation_alpha: 3,
      reputation_beta: 2,
      corroborated_count: 1,
    });
    expect(await readReporter(unrelated)).toEqual({
      reputation_alpha: 2,
      reputation_beta: 2,
      corroborated_count: 0,
    });
  }, 30_000);
});

describe("applyExternalResolution — late-confirm reputation free-ride is blocked", () => {
  it("trains only confirms strictly before the FIRST resolution, even across a second distinct-source resolution", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    const early = await enrolledKey(sql, T_REPORT);
    const late = await enrolledKey(sql, T_REPORT);

    // An early confirm PRECEDES the first resolution; a late confirm POSTDATES it.
    await addConfirm(id, early, T_CONFIRM);
    await applyExternalResolution(
      sql,
      registry,
      id,
      { source: "official", outcome: "confirmed" },
      T_RESOLVE,
    );

    // This confirm lands AFTER the report was already settled (the vote route
    // refuses it; the reputation math must independently refuse to train it).
    await addConfirm(id, late, "2026-07-12T08:15:00.000Z");

    // A second, independent-source validation. The pre-first-resolution
    // confirmer carries signal for it too; the late confirmer stays untrained.
    await applyExternalResolution(
      sql,
      registry,
      id,
      { source: "reviewer", outcome: "confirmed" },
      "2026-07-12T08:20:00.000Z",
    );

    expect((await readReporter(reporter)).reputation_alpha).toBe(4);
    expect(await readReporter(early)).toMatchObject({
      reputation_alpha: 4,
      corroborated_count: 2,
    });
    expect(await readReporter(late)).toEqual({
      reputation_alpha: 2,
      reputation_beta: 2,
      corroborated_count: 0,
    });
  }, 30_000);
});

describe("applyExternalResolution — idempotence under double resolution", () => {
  it("a second identical resolution updates the posterior exactly once", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);

    const first = await applyExternalResolution(
      sql,
      registry,
      id,
      { source: "official", outcome: "confirmed" },
      T_RESOLVE,
    );
    const second = await applyExternalResolution(
      sql,
      registry,
      id,
      { source: "official", outcome: "confirmed" },
      "2026-07-12T08:20:00.000Z",
    );
    expect(first).toEqual({ evidenceState: "externally_resolved", routingEligible: true });
    expect(second).toEqual({ evidenceState: "externally_resolved", routingEligible: true });

    expect(await readReporter(reporter)).toMatchObject({ reputation_alpha: 3, reputation_beta: 2 });
    expect(await readExternalEvidence(id)).toHaveLength(1);
  }, 30_000);

  it("a confirmer's corroborated_count also bumps exactly once", async () => {
    const { id } = await seedCrowdReport(sql, T_REPORT);
    const confirmer = await enrolledKey(sql, T_REPORT);
    await addConfirm(id, confirmer, T_CONFIRM);

    for (const now of [T_RESOLVE, "2026-07-12T08:30:00.000Z"]) {
      await applyExternalResolution(
        sql,
        registry,
        id,
        { source: "reviewer", outcome: "confirmed" },
        now,
      );
    }

    expect(await readReporter(confirmer)).toMatchObject({
      reputation_alpha: 3,
      corroborated_count: 1,
    });
  }, 30_000);
});

describe("applyExternalResolution — edges", () => {
  it("returns null for an unknown situation", async () => {
    const result = await applyExternalResolution(
      sql,
      registry,
      "oc:situation:does-not-exist",
      { source: "official", outcome: "confirmed" },
      T_RESOLVE,
    );
    expect(result).toBeNull();
  }, 30_000);
});
