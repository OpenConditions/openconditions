import type { RevisionedClass } from "@openconditions/core/server";
import {
  computeChangeKinds,
  contentHash,
  historyEligible,
  type Registry,
  sealRecord,
  type ValidationIssue,
} from "@openconditions/model";
import type postgres from "postgres";
import {
  type ColumnSpec,
  insertRows,
  type Sql,
  serializeBatch,
  upsertClause,
  writeBatches,
} from "./bulk.js";
import { updateCanonicalView } from "./canonical-view.js";
import { capRows, maxObservationsPerPollFromEnv } from "./caps.js";
import type { LatestCacheWrite } from "./latest-cache.js";
import { applyObservationRevisions, guardRetainedRights } from "./observation-revisions.js";
import { endRetiredChannels } from "./observation-series-end.js";
import { guardTurnover } from "./observation-turnover.js";
import { pause, RECORDS_PER_TURN } from "./pause.js";
import { publishSources, type SourcePublication } from "./publication.js";
import { type Deadline, endRecords, moveDeadlines, upsertRecords } from "./published-rows.js";
import { ERASURE_REASON, type RecordChange } from "./record-events.js";
import { foreignDraft } from "./record-ownership.js";
import { componentRows, effectRows, expiryOf, relationRows, rowOf } from "./record-rows.js";
import { stepTimer } from "./steps.js";
import { carriedUntil, earlierDeadline, isBulk } from "./unconfirmed.js";
import {
  endLeftOutSeries,
  endUnrestatedTransient,
  endUnstatedSeries,
  type ObservationCounts,
  type PollRef,
  writeObservationsIn,
} from "./write-observations.js";

type Rec = Record<string, unknown>;

/** One poll's parser output: drafts of each record class, all of one source. */
export interface SnapshotDrafts {
  situations?: readonly Rec[];
  features?: readonly Rec[];
  offers?: readonly Rec[];
  observations?: readonly Rec[];
}

export interface WriteContext extends PollRef {
  registry: Registry;
  /** This instance's id, stamped on every record it seals. */
  instanceId: string;
  /** The transaction time: every revision written now records it. */
  now: string;
  /** When the poll began that the snapshot came with, where it differs: its answers are counted by that. */
  polledAt?: string;
  /**
   * The snapshot holds every record the source publishes, so a stored record
   * it no longer holds has been withdrawn. False for a partial poll; per
   * class for a poll that holds some classes in full and others not (a flow
   * poll holds all its derived congestion, but only the sites that reported).
   * Observations are never withdrawn: a series outlives a missing reading
   * (see `statesComplete`).
   */
  complete: boolean | Readonly<Partial<Record<RevisionedClass, boolean>>>;
  /** Stored records a complete snapshot does not speak for: absent from it, they are not withdrawn. */
  retained?: ReadonlySet<string>;
  /** A required canonical rejection aborts the entire candidate within its transaction. */
  atomicCandidate?: boolean;
  /**
   * An answer of an earlier poll is read again to restore what the sweep ended.
   * It brings back no record whose own deadline has passed since.
   */
  reread?: boolean;
  observationRevisions?: readonly import("@openconditions/ingest-framework").ObservationRevision[];
  /**
   * The snapshot states every change-only reading its source publishes now
   * (a full parse with every role answered, or a poll of a whole list of
   * states): a polled change-only series it
   * does not state has ended, and its reading stops holding.
   */
  statesComplete?: boolean;
  /**
   * Features the snapshot's source answered for and the decode left out: their
   * change-only readings have ended, whatever else the snapshot states.
   */
  leftOut?: readonly string[];
  /**
   * The snapshot restates every transient reading of its source still in
   * effect (each vehicle's latest position): a transient series it does not
   * restate has ended.
   */
  restatesTransient?: boolean;
  /** False when the operator keeps no history of the source: its readings only move their latest rows. */
  keepsHistory?: false;
  /** Measure flow series growth. Enforce overlap for complete stable-id polls. */
  stableSeries?: boolean;
  /** The snapshot changes most of the source's places, and enough polls have stated the same change. */
  confirmedChange?: boolean;
  /** A full acquisition of the reporting sites' channel inventories, even when site coverage is partial. */
  completeSeries?: boolean;
  /** The most records of one class a poll may hold (default `MAX_ROWS_PER_SOURCE`). */
  maxRowsPerClass?: number;
  /**
   * The most readings a poll may hold (default
   * `OPENCONDITIONS_MAX_OBSERVATIONS_PER_POLL`, else `MAX_OBSERVATIONS_PER_POLL`).
   */
  maxObservationsPerPoll?: number;
  /**
   * What earlier polls of this process left in the source's latest rows: a
   * reading it shows unchanged is not read back (see `writeObservationsIn`).
   * The caller commits or discards it with the transaction.
   */
  latestCache?: LatestCacheWrite;
}

/** Whether a write holds every record of a class its source publishes. */
export function completeFor(ctx: Pick<WriteContext, "complete">, cls: RevisionedClass): boolean {
  return typeof ctx.complete === "boolean" ? ctx.complete : ctx.complete[cls] === true;
}

export interface ClassCounts {
  created: number;
  updated: number;
  restored: number;
  unchanged: number;
  withdrawn: number;
}

/** A draft that could not be stored, with why; the poll goes on without it. */
export interface Rejection {
  class: RevisionedClass | "observation";
  id: string | undefined;
  issues: readonly ValidationIssue[];
}

export interface WriteSummary {
  counts: Record<RevisionedClass, ClassCounts>;
  observations: ObservationCounts;
  rejected: Rejection[];
  /** Drafts left out for a later one of the poll with the same id: a fault of the reader's. */
  repeated: { class: RevisionedClass; id: string }[];
  /** Drafts left out because the operator erased what they are or are about: no fault of the poll. */
  erased: number;
  /** Records whose stored revision changed (created, updated, restored, withdrawn). */
  changed: { class: RevisionedClass; id: string; revision: number }[];
  /** Wall-clock ms of each stage of the write that ran, in the order they ran. */
  stepsMs: Record<string, number>;
}

const KERNEL: ColumnSpec[] = [
  { name: "id", type: "text" },
  { name: "record", type: "jsonb" },
  { name: "canonical_id", type: "text" },
  { name: "kind", type: "text" },
  { name: "type", type: "text" },
  { name: "subtype", type: "text" },
  { name: "domain", type: "text" },
  { name: "temporality", type: "text" },
  { name: "source_id", type: "text" },
  { name: "source_record_id", type: "text" },
  { name: "origin", type: "text" },
  { name: "access_mode", type: "text" },
  { name: "privacy_class", type: "text" },
  { name: "instance_id", type: "text" },
  { name: "revision", type: "integer" },
  { name: "recorded_at", type: "timestamptz" },
  { name: "content_hash", type: "text" },
  { name: "fetched_at", type: "timestamptz" },
  { name: "expires_at", type: "timestamptz" },
  { name: "geom", type: "geometry", geometry: true },
  { name: "country", type: "text" },
  { name: "subdivision", type: "text" },
  { name: "tombstone_reason", type: "text" },
  { name: "tombstoned_at", type: "timestamptz" },
];

export const CLASS_COLUMNS: Record<RevisionedClass, ColumnSpec[]> = {
  situation: [
    ...KERNEL,
    { name: "severity", type: "text" },
    { name: "severity_level", type: "smallint" },
    { name: "certainty", type: "text" },
    { name: "planned", type: "boolean" },
    { name: "validity_status", type: "text" },
    { name: "valid_from", type: "timestamptz" },
    { name: "valid_to", type: "timestamptz" },
    { name: "group_id", type: "text" },
  ],
  feature: [...KERNEL, { name: "lifecycle", type: "text" }],
  offer: [
    ...KERNEL,
    { name: "subject_class", type: "text" },
    { name: "subject_id", type: "text" },
    { name: "component_key", type: "text" },
    { name: "currency", type: "text" },
    { name: "valid_from", type: "timestamptz" },
    { name: "valid_to", type: "timestamptz" },
    { name: "min_price", type: "numeric" },
    { name: "max_price", type: "numeric" },
  ],
};

export const REVISION_COLUMNS = (cls: RevisionedClass): ColumnSpec[] => [
  { name: `${cls}_id`, type: "text" },
  { name: "revision", type: "integer" },
  { name: "recorded_at", type: "timestamptz" },
  { name: "change_kinds", type: "text[]" },
  { name: "snapshot", type: "jsonb" },
];

const EFFECT_COLUMNS: ColumnSpec[] = [
  { name: "situation_id", type: "text" },
  { name: "effect_id", type: "text" },
  { name: "phase_id", type: "text" },
  { name: "kind", type: "text" },
  { name: "applicability_kind", type: "text" },
  { name: "normalization", type: "text" },
  { name: "compliance", type: "text" },
  { name: "direction", type: "text" },
  { name: "valid_from", type: "timestamptz" },
  { name: "valid_to", type: "timestamptz" },
  { name: "geom", type: "geometry", geometry: true },
  { name: "value", type: "jsonb" },
];

const COMPONENT_COLUMNS: ColumnSpec[] = [
  { name: "feature_id", type: "text" },
  { name: "key", type: "text" },
  { name: "parent_key", type: "text" },
  { name: "kind", type: "text" },
  { name: "lifecycle", type: "text" },
  { name: "position", type: "geometry", geometry: true },
  { name: "external_ids", type: "jsonb" },
  { name: "details", type: "jsonb" },
  { name: "content_hash", type: "text" },
];

const RELATION_COLUMNS: ColumnSpec[] = [
  { name: "from_class", type: "text" },
  { name: "from_id", type: "text" },
  { name: "relation", type: "text" },
  { name: "to_class", type: "text" },
  { name: "to_id", type: "text" },
  { name: "component_key", type: "text" },
];

const DRAFTS_OF: Record<RevisionedClass, "situations" | "features" | "offers"> = {
  situation: "situations",
  feature: "features",
  offer: "offers",
};

const emptyCounts = (): ClassCounts => ({
  created: 0,
  updated: 0,
  restored: 0,
  unchanged: 0,
  withdrawn: 0,
});

/**
 * Writes one poll of one source, in one transaction under the source's
 * advisory lock. See {@link writeSnapshotIn}.
 */
export async function writeSnapshot(
  sql: postgres.Sql,
  sourceId: string,
  drafts: SnapshotDrafts,
  ctx: WriteContext,
): Promise<WriteSummary> {
  return publishSources(sql, [sourceId], (publication) =>
    writeSnapshotIn(publication, sourceId, drafts, ctx),
  );
}

/**
 * Writes one poll of one source inside the caller's transaction, which
 * publishes the source. An unchanged draft is not written: the
 * source's poll time says it was seen again. Revisioned records also skip
 * validation; an observation lookup may validate before comparison but
 * reports failures only for drafts it would write. A new or changed draft
 * is sealed and stored with a revision
 * naming what changed; a draft that fails validation is rejected and the
 * poll goes on. The record it was to replace stands as it was last read, for its
 * publisher still lists it. An offer is left to lapse instead (`carriedUntil`), since a
 * price says what something costs now. When the snapshot is complete, a stored record it no longer
 * holds is tombstoned `withdrawn`; one that comes back is restored with a
 * new revision. A poll holding more records of one class than a source may
 * publish is refused as a whole. The features that changed are relinked and
 * the fused rows they and the written readings feed are recomputed, in the
 * same transaction.
 */
export async function writeSnapshotIn(
  publication: SourcePublication,
  sourceId: string,
  drafts: SnapshotDrafts,
  ctx: WriteContext,
): Promise<WriteSummary> {
  const { tx } = publication;
  if (ctx.atomicCandidate) {
    for (const entries of Object.values(drafts)) {
      for (const draft of entries ?? []) {
        const result = sealRecord(ctx.registry, draft, {
          instanceId: ctx.instanceId,
          revision: 1,
          recordedAt: ctx.now,
        });
        if (!result.ok)
          throw new Error(
            `atomic candidate rejected ${String(draft["id"])}: ${JSON.stringify(result.issues)}`,
          );
      }
    }
  }
  if (ctx.atomicCandidate) await guardRetainedRights(tx, sourceId, drafts);
  const erasures = await publication.erasures();
  const revisions = ctx.observationRevisions?.filter(({ featureId }) => !erasures.names(featureId));
  const authority = await applyObservationRevisions(
    publication,
    sourceId,
    drafts.observations ?? [],
    revisions === undefined ? ctx : { ...ctx, observationRevisions: revisions },
  );
  drafts = { ...drafts, observations: authority.observations };
  const summary: WriteSummary = {
    counts: { situation: emptyCounts(), feature: emptyCounts(), offer: emptyCounts() },
    observations: {
      latest: 0,
      history: 0,
      kept: 0,
      unchanged: 0,
      outsideRetention: 0,
      pastRollup: 0,
      erased: 0,
      ended: 0,
    },
    rejected: [],
    repeated: [],
    erased: 0,
    changed: [],
    stepsMs: {},
  };
  const lap = stepTimer(summary.stepsMs);
  for (const cls of ["feature", "situation", "offer"] as const) {
    capRows(drafts[DRAFTS_OF[cls]] ?? [], cls, ctx.maxRowsPerClass);
  }
  capRows(
    drafts.observations ?? [],
    "observation",
    ctx.maxObservationsPerPoll ?? maxObservationsPerPollFromEnv(),
  );
  for (const cls of ["feature", "situation", "offer"] as const) {
    const classDrafts = drafts[DRAFTS_OF[cls]] ?? [];
    if (classDrafts.length === 0 && !completeFor(ctx, cls)) continue;
    await writeClass(publication, cls, sourceId, classDrafts, ctx, summary);
    lap(DRAFTS_OF[cls]);
  }
  if (ctx.atomicCandidate && completeFor(ctx, "feature")) {
    // Retained readings may survive a missing value, but never their source feature's withdrawal.
    const orphaned = await tx<{ series_id: string }[]>`
      SELECT l.series_id::text AS series_id FROM conditions.observation_latest l
      WHERE l.source_id = ${sourceId} AND l.feature_id IS NOT NULL
        AND (l.expires_at IS NULL OR l.expires_at > ${ctx.now}::timestamptz)
        AND NOT EXISTS (SELECT 1 FROM conditions.feature f
          WHERE f.id = l.feature_id AND f.source_id = ${sourceId} AND f.tombstoned_at IS NULL)`;
    await moveDeadlines(
      publication,
      sourceId,
      "observation_latest",
      orphaned.map((l) => ({ key: l.series_id, expiresAt: ctx.now })),
    );
  }
  const changedFeatures = new Set(
    summary.changed.filter((c) => c.class === "feature").map((c) => c.id),
  );
  summary.observations = await writeObservationsIn(
    publication,
    sourceId,
    drafts.observations ?? [],
    { ...ctx, changedFeatures, stepsMs: summary.stepsMs },
    summary.rejected,
  );
  summary.erased += summary.observations.erased;
  lap("readings");
  const leftOut = ctx.leftOut?.length
    ? await endLeftOutSeries(publication, sourceId, ctx.leftOut, ctx)
    : [];
  const unstated: Awaited<ReturnType<typeof endUnstatedSeries>> = ctx.statesComplete
    ? await endUnstatedSeries(publication, sourceId, drafts.observations ?? [], ctx)
    : { ended: [] };
  const completeSeries =
    ctx.completeSeries === true &&
    !summary.rejected.length &&
    !summary.observations.pastRollup &&
    !summary.erased;
  const retired = completeSeries
    ? await endRetiredChannels(
        publication,
        sourceId,
        drafts.features ?? [],
        drafts.observations ?? [],
        ctx.now,
      )
    : [];
  if (summary.observations.turnover)
    await guardTurnover(tx, sourceId, ctx, completeSeries, summary.observations.turnover, retired);
  const ended = [
    ...retired,
    ...leftOut,
    ...unstated.ended,
    ...(ctx.restatesTransient
      ? await endUnrestatedTransient(publication, sourceId, drafts.observations ?? [], ctx)
      : []),
  ];
  summary.observations.ended = authority.ended + ended.length;
  if (unstated.withheld) summary.observations.withheld = unstated.withheld;
  if (ctx.statesComplete || ctx.restatesTransient || completeSeries) lap("ended");
  if (ctx.atomicCandidate && summary.rejected.length > 0)
    throw new Error("atomic candidate rejected by storage");
  await updateCanonicalView(
    publication,
    ctx.registry,
    {
      sourceId,
      featureIds: summary.changed.filter((c) => c.class === "feature").map((c) => c.id),
      observations: drafts.observations ?? [],
      ended: [...authority.invalidated, ...ended].flatMap((e) =>
        e.featureId === null ? [] : [{ featureId: e.featureId, properties: [e.property] }],
      ),
    },
    ctx,
  );
  lap("canonical");
  return summary;
}

interface Stored {
  content_hash: string;
  revision: number;
  tombstoned: boolean;
  expires_at: Date | null;
}

/** Whether a draft leaves its stored record as it is: live, with the same content. */
export function unchanged(
  stored: Pick<Stored, "content_hash" | "tombstoned">,
  hash: string,
): boolean {
  return !stored.tombstoned && stored.content_hash === hash;
}

/**
 * The deadline a draft whose content is unchanged now states: the expiry is
 * when the source's statement lapses, not content, so it takes no revision.
 * Left at the first fetch's expiry, a record the source still publishes would
 * be expired by the sweep and restored by the next poll, over and over.
 */
export const deadlineOf = (draft: Rec): Deadline => ({
  key: draft["id"] as string,
  expiresAt: ((draft["freshness"] as Rec | undefined)?.["expiresAt"] as string | undefined) ?? null,
});

// Cap the list even for partial polls. Sending and planning 1,000 IDs cost
// more than reading by source when the source itself held only 1,000 rows.
const PARTIAL_LOOKUP_LIMIT = 500;

async function writeClass(
  publication: SourcePublication,
  cls: RevisionedClass,
  sourceId: string,
  drafts: readonly Rec[],
  ctx: WriteContext,
  summary: WriteSummary,
): Promise<void> {
  const { tx } = publication;
  const counts = summary.counts[cls];
  const complete = completeFor(ctx, cls);
  const byId = new Map<unknown, Rec>();
  for (const draft of drafts) {
    const id = draft["id"];
    if (typeof id === "string" && byId.has(id)) summary.repeated.push({ class: cls, id });
    byId.set(id, draft);
  }
  // Complete classes need every stored row to detect withdrawals. Partial lookups
  // run before validation, so only bind IDs that can occur in a Postgres text column.
  const ids =
    !complete && byId.size <= PARTIAL_LOOKUP_LIMIT
      ? [...byId.keys()].filter((id): id is string => typeof id === "string" && !id.includes("\0"))
      : undefined;
  const existing = new Map(
    (
      await tx.unsafe<(Stored & { id: string })[]>(
        `SELECT id, content_hash, revision, tombstoned_at IS NOT NULL AS tombstoned, expires_at
           FROM conditions.${cls} WHERE source_id = $1${ids ? " AND id = ANY($2::text[])" : ""}`,
        ids ? [sourceId, ids] : [sourceId],
      )
    ).map((r) => [r.id, r]),
  );

  const erasures = await publication.erasures();
  const sealed: { record: Rec; prev: Stored | undefined }[] = [];
  const expiryMoved: Rec[] = [];
  const unconfirmed: string[] = [];
  const reject = (draft: Rec, id: string | undefined, issues: readonly ValidationIssue[]) => {
    summary.rejected.push({ class: cls, id, issues });
    const prev = id === undefined ? undefined : existing.get(id);
    if (cls === "offer" && id !== undefined && prev && !prev.tombstoned && isBulk(draft))
      unconfirmed.push(id);
  };
  let handled = 0;
  for (const stated of byId.values()) {
    if (++handled % RECORDS_PER_TURN === 0) await pause();
    const draft = erasures.withoutRelations(stated);
    const id = typeof draft["id"] === "string" ? draft["id"] : undefined;
    const foreign = foreignDraft(draft, cls, sourceId, ctx.instanceId);
    if (foreign !== undefined) {
      reject(draft, id, [{ path: [], code: "custom", message: foreign }]);
      continue;
    }
    let hash: string;
    try {
      hash = contentHash(draft);
    } catch (err) {
      reject(draft, id, [{ path: [], code: "custom", message: (err as Error).message }]);
      continue;
    }
    const prev = id === undefined ? undefined : existing.get(id);
    if (prev !== undefined && unchanged(prev, hash)) {
      counts.unchanged++;
      if (expiryOf(draft) !== (prev.expires_at?.getTime() ?? null)) expiryMoved.push(draft);
      continue;
    }
    if (prev === undefined ? erasures.cover(draft) : erasures.concern(draft)) {
      summary.erased++;
      continue;
    }
    if (ctx.reread && (prev === undefined || prev.tombstoned)) {
      const until = expiryOf(draft);
      if (until !== null && until <= Date.parse(ctx.now)) {
        counts.unchanged++;
        continue;
      }
    }
    const result = sealRecord(ctx.registry, draft, {
      instanceId: ctx.instanceId,
      revision: (prev?.revision ?? 0) + 1,
      recordedAt: ctx.now,
    });
    if (!result.ok) {
      reject(draft, id, result.issues);
      continue;
    }
    sealed.push({ record: result.value, prev });
  }

  const until = unconfirmed.length > 0 ? await carriedUntil(tx, sourceId, "offer") : undefined;
  await moveDeadlines(publication, sourceId, cls, [
    ...expiryMoved.map(deadlineOf),
    ...(until === undefined
      ? []
      : unconfirmed.map((id) => ({
          key: id,
          expiresAt: earlierDeadline(existing.get(id)?.expires_at, until),
        }))),
  ]);
  const changedIds = sealed.filter((s) => s.prev && !s.prev.tombstoned).map((s) => s.record["id"]);
  const previous = await loadRecords(tx, sourceId, cls, changedIds as string[]);
  const revisions: Rec[] = [];
  for (const { record, prev } of sealed) {
    const id = record["id"] as string;
    let changeKinds: string[];
    if (prev === undefined) {
      counts.created++;
      changeKinds = ["created"];
    } else if (prev.tombstoned) {
      counts.restored++;
      changeKinds = ["created"];
    } else {
      counts.updated++;
      changeKinds = computeChangeKinds(ctx.registry, previous.get(id), record);
    }
    // An on-demand answer is a cache for one consumer's query: it keeps no history.
    if (historyEligible(record as unknown as Parameters<typeof historyEligible>[0])) {
      revisions.push(revisionRow(cls, record, changeKinds));
    }
    summary.changed.push({ class: cls, id, revision: record["revision"] as number });
  }

  const records = sealed.map((s) => s.record);
  await storeRecords(publication, sourceId, cls, records, ctx.registry, previous);
  await insertRows(tx, `${cls}_revision`, REVISION_COLUMNS(cls), revisions);

  if (complete) {
    const gone = [...existing.entries()]
      .filter(([id, r]) => !r.tombstoned && !byId.has(id) && ctx.retained?.has(id) !== true)
      .map(([id]) => id);
    await tombstoneRecords(publication, sourceId, cls, gone, "withdrawn", ctx, summary);
    counts.withdrawn += gone.length;
  }
}

/** A `*_revision` row: the stored record (without its evidence) and what changed. */
export function revisionRow(
  cls: RevisionedClass,
  record: Rec,
  changeKinds: readonly string[],
): Rec {
  const { evidence: _evidence, ...snapshot } = record;
  return {
    [`${cls}_id`]: record["id"],
    revision: record["revision"],
    recorded_at: record["recordedAt"],
    change_kinds: changeKinds,
    snapshot,
  };
}

/** Stored records of a source by id, ended ones too, each with its evidence when it has some. */
export async function loadRecords(
  tx: Sql,
  sourceId: string,
  cls: RevisionedClass,
  ids: readonly string[],
) {
  if (ids.length === 0) return new Map<string, Rec>();
  const record = cls === "situation" ? "conditions.federation_situation_snapshot(r)" : "r.record";
  const rows = await tx.unsafe<{ id: string; record: Rec }[]>(
    `SELECT r.id, ${record} AS record FROM conditions.${cls} r
      WHERE r.id = ANY($1::text[]) AND r.source_id = $2`,
    [ids as string[], sourceId],
  );
  return new Map(rows.map((r) => [r.id, r.record]));
}

/**
 * Upserts sealed records of one source, synchronises a feature's changed
 * components and re-materialises a situation's effects and every record's
 * relations. A tombstoned record keeps its components for its history but gets
 * no effect or relation rows.
 * `previous` holds the stored record each replaces, unless it had ended.
 */
export async function storeRecords(
  publication: SourcePublication,
  sourceId: string,
  cls: RevisionedClass,
  records: readonly Rec[],
  registry: Registry,
  previous: ReadonlyMap<string, Rec>,
): Promise<void> {
  if (records.length === 0) return;
  const { tx } = publication;
  await upsertRecords(
    publication,
    sourceId,
    cls,
    CLASS_COLUMNS[cls],
    records.map((r) => rowOf(cls, r)),
  );
  await publication.journal(
    sourceId,
    cls,
    records.map((record) => {
      const before = previous.get(record["id"] as string);
      // A write leaves the evidence beside the record as it is.
      const evidence = before?.["evidence"];
      const after = evidence === undefined ? record : { ...record, evidence };
      return { before, after };
    }),
  );
  const ids = records.map((r) => r["id"] as string);
  await clearRelationsAndEffects(tx, cls, ids);
  const live = records.filter((r) => r["tombstone"] === undefined);
  if (cls === "situation") {
    await insertRows(
      tx,
      "situation_effect",
      EFFECT_COLUMNS,
      live.flatMap((r) => effectRows(registry, r)),
    );
    await enqueueBindings(
      tx,
      records.map((r) => ({ id: r["id"] as string, revision: r["revision"] as number })),
    );
  }
  if (cls === "feature") {
    await syncFeatureComponents(tx, records);
  }
  await insertRows(
    tx,
    "record_relation",
    RELATION_COLUMNS,
    live.flatMap((r) => relationRows(cls, r)),
    "ON CONFLICT DO NOTHING",
  );
}

/** Synchronises keyed components without writing rows whose full content hash is unchanged. */
async function syncFeatureComponents(tx: Sql, records: readonly Rec[]): Promise<void> {
  const keyOf = (featureId: unknown, key: unknown) => JSON.stringify([featureId, key]);
  for (const batch of writeBatches(records)) {
    const ids = batch.map((record) => record["id"] as string);
    const desired = batch.flatMap(componentRows);
    const held = await tx<{ feature_id: string; key: string; content_hash: string }[]>`
      SELECT feature_id, key, content_hash FROM conditions.feature_component
       WHERE feature_id = ANY(${ids}::text[])`;
    const desiredKeys = new Set(desired.map((row) => keyOf(row["feature_id"], row["key"])));
    const missing = held
      .filter((row) => !desiredKeys.has(keyOf(row.feature_id, row.key)))
      .map(({ feature_id, key }) => ({ feature_id, key }));
    for (const gone of writeBatches(missing)) {
      await tx`
        DELETE FROM conditions.feature_component c
         USING jsonb_to_recordset(${await serializeBatch(tx, gone)}::text::jsonb)
               AS gone(feature_id text, key text)
         WHERE c.feature_id = gone.feature_id AND c.key = gone.key`;
    }
    const current = new Map(held.map((row) => [keyOf(row.feature_id, row.key), row.content_hash]));
    await insertRows(
      tx,
      "feature_component",
      COMPONENT_COLUMNS,
      desired.filter(
        (row) => current.get(keyOf(row["feature_id"], row["key"])) !== row["content_hash"],
      ),
      upsertClause(["feature_id", "key"], COMPONENT_COLUMNS),
    );
  }
}

/**
 * Queues the graph binding of situations whose stored revision changed, in
 * the writing transaction: a revision is never visible without its binding
 * work. The binder places a live situation and its effects, and drops the
 * bindings of a tombstoned one. Queued rows are taken in key order, as the
 * binder settles them, so the two never wait on each other in a cycle.
 */
async function enqueueBindings(tx: Sql, refs: readonly { id: string; revision: number }[]) {
  if (refs.length === 0) return;
  await tx`
    INSERT INTO conditions.binding_queue
      (record_class, record_id, effect_id, record_revision, attempts, next_attempt_at,
       last_error, updated_at)
    SELECT 'situation', r.id, '', r.revision, 0, now(), NULL, now()
      FROM jsonb_to_recordset(${await serializeBatch(tx, refs)}::text::jsonb) AS r(id text, revision int)
     ORDER BY r.id
    ON CONFLICT (record_class, record_id, effect_id) DO UPDATE SET
      record_revision = excluded.record_revision, attempts = 0, next_attempt_at = now(),
      last_error = NULL, updated_at = now()`;
}

async function clearRelationsAndEffects(tx: Sql, cls: RevisionedClass, ids: string[]) {
  if (cls === "situation") {
    await tx`DELETE FROM conditions.situation_effect WHERE situation_id = ANY(${ids}::text[])`;
  }
  await tx`
    DELETE FROM conditions.record_relation
    WHERE from_class = ${cls} AND from_id = ANY(${ids}::text[])`;
}

/**
 * What an erased record keeps of its provenance: whose and which record it
 * was, and under what terms.
 */
const ERASED_PROVENANCE = [
  "origin",
  "sourceId",
  "sourceFormat",
  "accessMode",
  "recordId",
  "instanceId",
  "attribution",
  "upstream",
  "privacy",
] as const;

/**
 * An erased record as it stays until the history window purges its row: what
 * it was (class, kind, ids, source) so its tombstone still answers for it,
 * and nothing of what it said or where — the rights to that were revoked.
 */
function erasedStub(record: Rec): Rec {
  const provenance = record["provenance"] as Rec;
  const stub: Rec = {};
  for (const key of ["id", "class", "kind", "type", "domain", "temporality", "canonicalId"]) {
    if (record[key] !== undefined) stub[key] = record[key];
  }
  stub["provenance"] = Object.fromEntries(
    ERASED_PROVENANCE.filter((k) => provenance[k] !== undefined).map((k) => [k, provenance[k]]),
  );
  return stub;
}

/**
 * Tombstones stored records of one source: a new revision whose record carries the
 * tombstone (content unchanged, so the content hash stays), the row marked,
 * and the effect and relation rows removed so nothing joins a record that no
 * longer exists. Ids of another source's records are left alone. A feature keeps its component rows for its history.
 *
 * An erasure (`rights_revoked`) also removes the record's revision history
 * and its earlier events: the erased content must not outlive the erasure
 * there for the history window. The tombstoned row stays, as the fact that the
 * record is erased.
 */
export async function tombstoneRecords(
  publication: SourcePublication,
  sourceId: string,
  cls: RevisionedClass,
  ids: readonly string[],
  reason: string,
  ctx: Pick<WriteContext, "registry" | "now">,
  summary?: WriteSummary,
): Promise<void> {
  if (ids.length === 0) return;
  const { tx } = publication;
  const previous = await loadRecords(tx, sourceId, cls, ids);
  ids = [...previous.keys()];
  if (ids.length === 0) return;
  const erased = reason === ERASURE_REASON;
  const revisions: Rec[] = [];
  const bindings: { id: string; revision: number }[] = [];
  const rows: Rec[] = [];
  const changes: RecordChange[] = [];
  for (const id of new Set(ids)) {
    const before = previous.get(id);
    if (before === undefined) continue;
    const { evidence, ...prev } = before;
    const prevRevision = prev["revision"] as number;
    const revision = prevRevision + 1;
    const recordedAt = ctx.now;
    const kept = erased ? erasedStub(prev) : prev;
    const next: Rec = { ...kept, tombstone: { reason, at: ctx.now }, revision, recordedAt };
    if (historyEligible(prev as unknown as Parameters<typeof historyEligible>[0])) {
      revisions.push(revisionRow(cls, next, computeChangeKinds(ctx.registry, prev, next)));
    }
    summary?.changed.push({ class: cls, id, revision });
    bindings.push({ id, revision });
    rows.push({
      id,
      record: next,
      revision,
      recorded_at: recordedAt,
      tombstone_reason: reason,
      tombstoned_at: ctx.now,
    });
    changes.push({ before, after: evidence === undefined ? next : { ...next, evidence } });
  }
  await endRecords(publication, sourceId, cls, rows, erased);
  if (erased) {
    await publication.retract(sourceId, cls, changes);
    await tx.unsafe(`DELETE FROM conditions.${cls}_revision WHERE ${cls}_id = ANY($1::text[])`, [
      ids as string[],
    ]);
    if (cls === "feature") {
      await tx`DELETE FROM conditions.feature_component WHERE feature_id = ANY(${ids as string[]})`;
    }
  } else {
    await publication.journal(sourceId, cls, changes);
    await insertRows(tx, `${cls}_revision`, REVISION_COLUMNS(cls), revisions);
  }
  if (cls === "situation") {
    await tx`DELETE FROM conditions.situation_effect WHERE situation_id = ANY(${ids as string[]})`;
    await enqueueBindings(tx, bindings);
  }
  await tx`
    DELETE FROM conditions.record_relation
    WHERE from_class = ${cls} AND from_id = ANY(${ids as string[]})`;
}
