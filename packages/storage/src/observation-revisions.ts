import type { ObservationRevision } from "@openconditions/ingest-framework";
import { contentHash, jcs } from "@openconditions/model";
import { insertRows, type Sql, serializeBatch, upsertClause, writeBatches } from "./bulk.js";
import type { SourcePublication } from "./publication.js";
import { updateSeries } from "./published-rows.js";
import type { SnapshotDrafts, WriteContext } from "./write-records.js";

type Rec = Record<string, unknown>;
const rights = (r: Rec) => {
  const p = r["provenance"] as Rec;
  return jcs([
    p["attribution"] ?? null,
    p["upstream"] ?? [],
    p["mergedSources"] ?? [],
    p["accessMode"] ?? null,
    p["privacy"] ?? null,
  ]);
};

/** Refuse a rights transition while retained readings still carry the earlier grant and credit. */
export async function guardRetainedRights(tx: Sql, source: string, drafts: SnapshotDrafts) {
  const held = await tx<
    { id: string; record: Rec }[]
  >`SELECT f.id, f.record FROM conditions.feature f
    WHERE f.source_id = ${source} AND EXISTS
      (SELECT 1 FROM conditions.observation_latest l WHERE l.feature_id = f.id AND l.source_id = ${source})`;
  const features = new Map(held.map((r) => [r.id, r.record]));
  for (const draft of drafts.features ?? []) {
    const prior = features.get(draft["id"] as string);
    if (prior && rights(prior) !== rights(draft))
      throw new Error("atomic candidate rejected: retained reading rights transition");
  }
  for (const draft of drafts.observations ?? []) {
    const subject = draft["subject"] as Rec;
    const feature = features.get(subject?.["featureId"] as string);
    if (feature && rights(feature) !== rights(draft))
      throw new Error("atomic candidate rejected: reading and feature rights differ");
  }
}

const REVISION_COLUMNS = [
  { name: "source_id", type: "text" },
  { name: "feature_id", type: "text" },
  { name: "property", type: "text" },
  { name: "measured_at", type: "timestamptz" },
  { name: "rank", type: "text" },
  { name: "signature", type: "text" },
  { name: "suppressed", type: "boolean" },
];
const REVISION_CONFLICT = upsertClause(["source_id", "feature_id", "property"], REVISION_COLUMNS);

interface StoredRevision {
  measured_at: Date;
  rank: string;
  signature: string;
}

const keyOf = (r: ObservationRevision) => `${r.featureId}/${r.property}`;

async function loadRevision(tx: Sql, source: string, revision: ObservationRevision) {
  const [prior] = await tx<StoredRevision[]>`
    SELECT measured_at, rank, signature FROM conditions.observation_revision
    WHERE source_id=${source} AND feature_id=${revision.featureId} AND property=${revision.property}`;
  return prior;
}

async function loadDistinctRevisions(
  tx: Sql,
  source: string,
  batch: readonly ObservationRevision[],
) {
  // A repeated key must see the preceding write. Keep point lookups for those batches and singletons.
  if (batch.length === 1 || new Set(batch.map(keyOf)).size !== batch.length) return;
  const keys = batch.map((r) => ({ feature_id: r.featureId, property: r.property }));
  type Row = StoredRevision & { feature_id: string; property: string };
  const held = await tx<Row[]>`
    SELECT feature_id, property, measured_at, rank, signature
    FROM conditions.observation_revision
    JOIN jsonb_to_recordset(${tx.json(keys)}) AS k(feature_id text, property text)
      USING (feature_id, property)
    WHERE source_id=${source}`;
  return new Map(held.map((r) => [`${r.feature_id}/${r.property}`, r]));
}

/** The authority is stored, so it survives process and cache restarts. */
export async function applyObservationRevisions(
  publication: SourcePublication,
  source: string,
  observations: readonly Rec[],
  ctx: WriteContext,
) {
  const { tx } = publication;
  const blocked = new Set<string>();
  const invalidated: { featureId: string; property: string }[] = [];
  let ended = 0;

  async function expire(revision: ObservationRevision) {
    const { featureId, property } = revision;
    blocked.add(keyOf(revision));
    invalidated.push({ featureId, property });
    const live = await tx<{ series_id: string; reading: Rec; record: Rec }[]>`
      SELECT l.series_id::text AS series_id, l.reading,
             conditions.observation_record(l.template, l.reading) AS record
        FROM conditions.observation_latest l
       WHERE l.source_id=${source} AND l.feature_id=${featureId} AND l.property=${property}
         AND (l.expires_at IS NULL OR l.expires_at > ${ctx.now}::timestamptz)
       ORDER BY l.series_id FOR UPDATE`;
    // The hash is of the complete record, not of the part the row holds.
    await updateSeries(
      publication,
      source,
      [
        { name: "reading", type: "jsonb" },
        { name: "expires_at", type: "timestamptz" },
        { name: "effective_until", type: "timestamptz" },
        { name: "updated_at", type: "timestamptz" },
      ],
      live.map(({ series_id, reading, record }) => ({
        series_id,
        reading: {
          ...reading,
          freshness: { ...(reading["freshness"] as Rec), expiresAt: ctx.now },
          validUntil: ctx.now,
          contentHash: contentHash({ ...record, validUntil: ctx.now }),
        },
        expires_at: ctx.now,
        effective_until: ctx.now,
        updated_at: ctx.now,
      })),
    );
    ended += live.length;
  }

  const revisions = ctx.observationRevisions ?? [];
  for (const batch of writeBatches(revisions)) {
    const priors = await loadDistinctRevisions(tx, source, batch);
    // Repeated keys and singletons use ordered writes instead of insertRows.
    if (!priors) await serializeBatch(tx, batch);
    const accepted: ObservationRevision[] = [];
    for (const revision of batch) {
      const key = keyOf(revision);
      const prior = priors ? priors.get(key) : await loadRevision(tx, source, revision);
      const clock = Date.parse(revision.measuredAt);
      const previous = prior?.measured_at.getTime();
      if (
        prior &&
        previous === clock &&
        prior.rank === revision.rank &&
        prior.signature !== revision.signature
      )
        throw new Error("atomic candidate rejected: ambiguous equal-time provider correction");
      if (
        prior &&
        ((previous ?? -Infinity) > clock || (previous === clock && prior.rank > revision.rank))
      ) {
        blocked.add(key);
        continue;
      }
      if (priors) {
        accepted.push(revision);
        continue;
      }
      await tx`INSERT INTO conditions.observation_revision
        (source_id, feature_id, property, measured_at, rank, signature, suppressed)
        VALUES (${source}, ${revision.featureId}, ${revision.property}, ${revision.measuredAt}, ${revision.rank}, ${revision.signature}, ${revision.suppressed})
        ON CONFLICT (source_id, feature_id, property) DO UPDATE SET
        measured_at=excluded.measured_at, rank=excluded.rank, signature=excluded.signature, suppressed=excluded.suppressed`;
      if (revision.suppressed) await expire(revision);
    }
    if (accepted.length === 0) continue;
    await insertRows(
      tx,
      "observation_revision",
      REVISION_COLUMNS,
      accepted.map((r) => ({
        source_id: source,
        feature_id: r.featureId,
        property: r.property,
        measured_at: r.measuredAt,
        rank: r.rank,
        signature: r.signature,
        suppressed: r.suppressed,
      })),
      REVISION_CONFLICT,
    );
    for (const revision of accepted) if (revision.suppressed) await expire(revision);
  }
  return {
    observations: observations.filter(
      (o) => !blocked.has(`${(o["subject"] as Rec)?.["featureId"]}/${o["property"]}`),
    ),
    invalidated,
    ended,
  };
}
