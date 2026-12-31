import {
  crowdEvidencePolicy,
  evidenceRowsToLedger,
  type ReportEvidenceRow,
} from "@openconditions/contrib-core";
import { type EvidencePolicyResult, evaluateEvidence } from "@openconditions/core";
import { crowdRulesFor, type Registry } from "@openconditions/model";
import {
  CROWD_SOURCE_ID,
  isPeerCopy,
  loadRecords,
  refreshFused,
  type SourcePublication,
  storeEvidence,
} from "@openconditions/storage";
import type postgres from "postgres";

type Tx = postgres.TransactionSql;

interface EvidenceDbRow {
  id: string;
  evidence_kind: string;
  actor_key_id: string | null;
  source_id: string | null;
  occurred_at: Date;
  details: unknown;
}

/** An evaluation plus the distinct keys that corroborated the report. */
export type EvidenceResult = EvidencePolicyResult & { corroborations: number };

/**
 * Recompute a crowd situation's evidence summary from its authoritative
 * `report_evidence` ledger and persist it. Projects the rows into core's
 * replayable ledger, builds the policy from the kind's crowd rules, runs the
 * pure `evaluateEvidence`, and writes back `evidence_state`,
 * `routing_eligible`, `confidence_score`, `corroborations` and the expiry, in
 * `expires_at` and the record's `freshness.expiresAt` alike — a peer's report
 * keeps its stated expiry and lives at least that long here. The expiry is
 * derived, not content: it writes no revision. Evidence that comes out as it
 * was changes nothing; evidence that moved is an event of its own at the
 * revision the report stands at.
 *
 * `now` is the evaluation instant, threaded through for determinism: the same
 * ledger recomputed at the same `now` always yields byte-identical results.
 *
 * The publication holds the crowd's lock from before the ledger is read, so
 * no evidence committed meanwhile is ever masked by an older evaluation.
 *
 * Returns `null` (and writes nothing) when the situation does not exist, is
 * not a crowd report (a feed record's lifetime is its source's), its kind
 * takes no crowd reports, or it has no evidence rows.
 */
export async function recomputeEvidence(
  publication: SourcePublication,
  registry: Registry,
  situationId: string,
  now: string,
): Promise<EvidenceResult | null> {
  const { tx } = publication;
  const before = (await loadRecords(tx, "situation", [situationId])).get(situationId);
  if (before === undefined || originOf(before) !== "crowd") return null;
  const rules = crowdRulesFor(registry, {
    class: "situation",
    kind: before["kind"] as string,
    type: before["type"] as string,
  });
  if (rules === undefined) return null;

  const evaluated = await evaluate(tx, "situation", situationId, rules, now);
  if (evaluated === null) return null;
  const { result, corroborations } = evaluated;
  // A peer's report lives as long as its own instance says (its evidence
  // there may extend it), longer when the evidence here does, and ends
  // when the evidence here negates it. Its stated expiry stays the peer's.
  const stated = isPeerCopy(before);
  const expiresAt =
    stated && result.state !== "negated"
      ? later(result.expiresAt, (before["freshness"] as { expiresAt?: string }).expiresAt)
      : result.expiresAt;
  const evidence = {
    state: result.state,
    confidenceScore: result.confidenceScore,
    routingEligible: result.routingEligible,
    corroborations,
  };
  const changed = await storeEvidence(
    publication,
    CROWD_SOURCE_ID,
    { situation: situationId, routingEligible: result.routingEligible, stated },
    { ...evidence, expiresAt },
  );
  if (changed) {
    const freshness = { ...(before["freshness"] as object), ...(stated ? {} : { expiresAt }) };
    await publication.journal(CROWD_SOURCE_ID, "situation", [
      { before, after: { ...before, freshness, evidence } },
    ]);
  }
  return { ...result, expiresAt, corroborations };
}

const originOf = (record: Record<string, unknown>) =>
  (record["provenance"] as { origin?: string } | undefined)?.origin;

const later = (a: string, b: string | undefined) =>
  b !== undefined && Date.parse(b) > Date.parse(a) ? new Date(b).toISOString() : a;

/**
 * Evaluates one crowd record's ledger under its crowd rules: the evidence
 * state, its lifetime, and how many distinct keys besides the reporter's
 * confirmed it. Null when the record has no evidence rows.
 */
async function evaluate(
  tx: Tx,
  recordClass: "situation" | "observation",
  recordId: string,
  rules: NonNullable<ReturnType<typeof crowdRulesFor>>,
  now: string,
): Promise<{ result: EvidencePolicyResult; corroborations: number } | null> {
  const evidenceRows = await tx<EvidenceDbRow[]>`
    SELECT id, evidence_kind, actor_key_id, source_id, occurred_at, details
    FROM conditions.report_evidence
    WHERE record_class = ${recordClass} AND record_id = ${recordId} AND component_key = ''
    ORDER BY occurred_at, id
  `;
  if (evidenceRows.length === 0) return null;
  const rows: ReportEvidenceRow[] = evidenceRows.map((row) => ({
    id: row.id,
    evidenceKind: row.evidence_kind,
    actorKeyId: row.actor_key_id,
    sourceId: row.source_id,
    occurredAt: new Date(row.occurred_at).toISOString(),
    details: row.details,
  }));
  const ledger = evidenceRowsToLedger(rows, now);
  const result = evaluateEvidence(ledger, crowdEvidencePolicy(rules));
  const nowMs = Date.parse(now);
  const admissible = ledger.entries.filter((e) => Date.parse(e.at) <= nowMs);
  const originator = admissible.find((e) => e.kind === "report")?.reporterKey;
  const corroborations = new Set(
    admissible
      .filter((e) => e.kind === "confirm" || e.kind === "report")
      .map((e) => e.reporterKey)
      .filter((key) => key !== undefined && key !== originator),
  ).size;
  return { result, corroborations };
}

/**
 * Recomputes a crowd observation's evidence from its ledger, as
 * {@link recomputeEvidence} does a crowd situation's, into the columns of
 * the crowd row holding it (`evidence_state`, `confidence_score`,
 * `corroborations`) and its lifetime (`expires_at` and the record's
 * `freshness.expiresAt`, no revision: observations have none), then
 * recomputes the fused row its subject shows, since a report's evidence is
 * its fusion tier. `now` is the evaluation instant, as for situations. Null when no crowd row
 * holds the observation any more (a later report of its series replaced
 * it) or it has no evidence.
 */
export async function recomputeObservationEvidence(
  publication: SourcePublication,
  registry: Registry,
  observationId: string,
  now: string,
): Promise<EvidenceResult | null> {
  const { tx } = publication;
  const [row] = await tx<
    { series_id: string; property: string; feature_id: string | null; instance_id: string }[]
  >`
    SELECT series_id::text AS series_id, property, feature_id,
           template #>> '{provenance,instanceId}' AS instance_id
      FROM conditions.observation_latest
     WHERE crowd_record_id = ${observationId} FOR UPDATE
  `;
  if (row === undefined) return null;
  const rules = crowdRulesFor(registry, { class: "observation", property: row.property });
  if (rules === undefined) return null;
  const evaluated = await evaluate(tx, "observation", observationId, rules, now);
  if (evaluated === null) return null;
  const { result, corroborations } = evaluated;
  await storeEvidence(
    publication,
    CROWD_SOURCE_ID,
    { seriesId: row.series_id },
    {
      state: result.state,
      confidenceScore: result.confidenceScore,
      corroborations,
      expiresAt: result.expiresAt,
    },
  );
  if (row.feature_id !== null) {
    // The fused row is this instance's, the one that landed the report.
    await refreshFused(tx, registry, [{ featureId: row.feature_id, properties: [row.property] }], {
      instanceId: row.instance_id,
      now,
    });
  }
  return { ...result, corroborations };
}
