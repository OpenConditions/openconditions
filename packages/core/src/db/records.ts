import { FUSED_SOURCE_IDS, type Registry } from "@openconditions/model";
import type postgres from "postgres";
import { CONTRIBUTOR_RECEIPT_VERSION } from "../contributor-receipts.js";
import {
  currentReadingClauses,
  liveClauses,
  readingColumns,
  selectionSettled,
} from "../live-rows.js";
import { recordFromHistory, type SeriesKey } from "../observation-codec.js";
import type { QueryRunner } from "../query-runner.js";
import type { RevisionedClass } from "./record-schema.js";

type Rec = Record<string, unknown>;

/** A stored record's materialised evidence, merged back as `evidence` (situations only). */
export function withEvidence(row: Rec): Rec {
  const record = row["record"] as Rec;
  if (row["evidence_state"] == null) return record;
  return {
    ...record,
    evidence: {
      state: row["evidence_state"],
      confidenceScore: row["confidence_score"],
      routingEligible: row["routing_eligible"],
      corroborations: row["corroborations"],
      ...(row["flagged_at"] != null
        ? { flaggedAt: (row["flagged_at"] as Date).toISOString() }
        : {}),
    },
  };
}

export const EVIDENCE: Record<RevisionedClass, string> = {
  situation: ", evidence_state, confidence_score, routing_eligible, corroborations, flagged_at",
  feature: "",
  offer: "",
};

/** `cls` is interpolated into SQL, so it must be one of the record tables. */
function assertRecordClass(cls: string): void {
  if (!Object.hasOwn(EVIDENCE, cls))
    throw new Error(`${JSON.stringify(cls)} is not a record class`);
}

/** Only the instance may see the row left after an erasure, even among ended records. */
export const NOT_ERASED = "tombstone_reason IS DISTINCT FROM 'rights_revoked'";

/**
 * One stored record by id, ended or not, as the record table holds it (with
 * its evidence summary when it has one); undefined when there is none, and for
 * one that was erased: what is left of it is for the instance itself.
 */
export async function readRecord(
  sql: postgres.Sql,
  cls: RevisionedClass,
  id: string,
): Promise<Rec | undefined> {
  assertRecordClass(cls);
  const [row] = await sql.unsafe<Rec[]>(
    `SELECT record${EVIDENCE[cls]} FROM conditions.${cls}
      WHERE id = $1 AND ${NOT_ERASED}`,
    [id],
  );
  return row === undefined ? undefined : withEvidence(row);
}

export interface Revision {
  revision: number;
  recordedAt: string;
  changeKinds: string[];
  record: Rec;
}

/** A record's newest `limit` revisions, oldest first: what changed and the record as it stood. */
export async function readRevisions(
  db: QueryRunner,
  cls: RevisionedClass,
  id: string,
  limit: number,
): Promise<Revision[]> {
  assertRecordClass(cls);
  const rows = await db.execute<
    { revision: number; recorded_at: Date; change_kinds: string[]; snapshot: Rec }[]
  >(
    `SELECT revision, recorded_at, change_kinds, snapshot FROM conditions.${cls}_revision
      WHERE ${cls}_id = $1 ORDER BY revision DESC LIMIT $2`,
    [id, limit],
  );
  return [...rows].reverse().map((r) => ({
    revision: r.revision,
    recordedAt: r.recorded_at.toISOString(),
    changeKinds: r.change_kinds,
    record: r.snapshot,
  }));
}

type Runner = postgres.Sql | postgres.TransactionSql;

/**
 * Whether this instance speaks for the source of the row aliased `t`, and nobody
 * else's records of it are shown: a copy for others is made of such rows alone.
 * While a source changes hands it is neither side's to copy.
 */
const spokenForHere = (t: string): string =>
  `NOT EXISTS (SELECT 1 FROM conditions.source_authority a
                WHERE a.source_id = ${t}.source_id
                  AND (a.origin IS NOT NULL OR a.shown_generation < a.generation))`;

/**
 * Every record of a class that is live at `at`, by the clauses its list goes by,
 * with its evidence summary, a page at a time in id order: the archive's read. It
 * covers this instance's own sources. Run it inside one
 * repeatable-read transaction for a consistent snapshot.
 */
export async function* scanRecords(
  sql: Runner,
  cls: RevisionedClass,
  opts: { at: string; pageSize?: number },
): AsyncGenerator<Rec[]> {
  assertRecordClass(cls);
  const pageSize = opts.pageSize ?? 1000;
  let after = "";
  for (;;) {
    const rows = await sql.unsafe<Rec[]>(
      `SELECT id, record${EVIDENCE[cls]} FROM conditions.${cls} r
        WHERE ${[
          "r.id > $1",
          ...liveClauses(cls, "r", "$3"),
          selectionSettled("r"),
          spokenForHere("r"),
        ].join(" AND ")}
        ORDER BY id LIMIT $2`,
      [after, pageSize, opts.at],
    );
    if (rows.length === 0) return;
    yield rows.map(withEvidence);
    if (rows.length < pageSize) return;
    const last = rows[rows.length - 1];
    if (last === undefined) return;
    after = last["id"] as string;
  }
}

/**
 * The latest reading of every series that is current at `at`, by the clauses the
 * public list goes by, with its evidence summary, a page at a time in series order:
 * the archive's read. Fused readings restate others and are left out.
 */
export async function* scanLatestObservations(
  sql: Runner,
  opts: { at: string; pageSize?: number },
): AsyncGenerator<Rec[]> {
  const pageSize = opts.pageSize ?? 1000;
  let after = "0";
  for (;;) {
    const rows = await sql.unsafe<Rec[]>(
      `SELECT l.series_id::text AS series_id, ${readingColumns("l")}
         FROM conditions.observation_latest l
        WHERE ${[
          "l.series_id > $1::bigint",
          "l.source_id <> ALL($4::text[])",
          ...currentReadingClauses("l", "$3", "public"),
          spokenForHere("l"),
        ].join(" AND ")}
        ORDER BY l.series_id LIMIT $2`,
      [after, pageSize, opts.at, [...FUSED_SOURCE_IDS]],
    );
    if (rows.length === 0) return;
    yield rows.map(withEvidence);
    if (rows.length < pageSize) return;
    const last = rows[rows.length - 1];
    if (last === undefined) return;
    after = last["series_id"] as string;
  }
}

/**
 * The reading of a series in effect now (with `sinceAt`), or undefined. A
 * crowd reading carries its evidence summary, materialised beside it as a
 * crowd situation's is; an observation is never routing-eligible.
 */
export async function readLatestObservation(
  sql: postgres.Sql,
  key: SeriesKey,
): Promise<Rec | undefined> {
  const [row] = await sql<Rec[]>`
    SELECT conditions.observation_record(template, reading) AS record, evidence_state,
           confidence_score, false AS routing_eligible, corroborations
      FROM conditions.observation_latest
     WHERE subject_key = ${key.subjectKey} AND property = ${key.property}
       AND qualifier_key = ${key.qualifierKey} AND source_id = ${key.sourceId}`;
  return row === undefined ? undefined : withEvidence(row);
}

/** One cluster of the canonical view: the canonical feature, its members and components. */
export interface CanonicalFeature {
  canonicalFeatureId: string;
  survivorId: string;
  memberIds: string[];
  components: {
    key: string;
    kind: string;
    parentKey?: string;
    members: { featureId: string; key: string }[];
  }[];
}

/**
 * The canonical feature a feature belongs to, by a member's id or the
 * canonical id itself: one lookup, since every feature, linked or alone, has
 * a canonical row. Undefined for a feature this instance does not hold live.
 */
export async function readCanonical(
  sql: Runner,
  featureId: string,
): Promise<CanonicalFeature | undefined> {
  const [row] = await sql<
    {
      canonical_feature_id: string;
      survivor_id: string;
      member_ids: string[];
      components: CanonicalFeature["components"];
    }[]
  >`
    SELECT canonical_feature_id, survivor_id, member_ids, components
      FROM conditions.feature_canonical
     WHERE canonical_feature_id = ${featureId} OR member_ids @> ARRAY[${featureId}]::text[]
     LIMIT 1`;
  return row === undefined
    ? undefined
    : {
        canonicalFeatureId: row.canonical_feature_id,
        survivorId: row.survivor_id,
        memberIds: row.member_ids,
        components: row.components,
      };
}

/** Shared by range, page and evidence reads of raw samples aliased o. */
export const HISTORY_JOINS = `
      JOIN conditions.observation_descriptor d ON d.id = o.descriptor_id AND d.series_id = o.series_id
      LEFT JOIN conditions.source_poll_attempt a ON a.id = o.fetch_id
      LEFT JOIN conditions.contributor_receipt receipt
        ON receipt.id = o.extra #>> '{provenance,creditReceiptId}'
       AND receipt.id = d.receipt_id AND receipt.version = ${CONTRIBUTOR_RECEIPT_VERSION}`;

/** One preceding reading and those within a report's lifetime, using the acquired metadata. */
export async function readObservationNeighbours(
  sql: postgres.Sql,
  registry: Registry,
  seriesId: string,
  at: Date,
  alive: Date,
): Promise<Rec[]> {
  const rows = await sql<(Rec & { template: Rec; payload_hashes: string[] | null })[]>`
    SELECT o.*, d.template, a.payload_hashes, receipt.provenance AS captured_provenance
    FROM (
      (SELECT * FROM conditions.observation
        WHERE series_id = ${seriesId}::bigint AND phenomenon_start <= ${at}
        ORDER BY phenomenon_start DESC, issued_at DESC, retention_days DESC LIMIT 1)
      UNION ALL
      (SELECT * FROM conditions.observation
        WHERE series_id = ${seriesId}::bigint AND phenomenon_start > ${at}
          AND phenomenon_start <= ${alive})
    ) o ${sql.unsafe(HISTORY_JOINS)}
    WHERE receipt.provenance IS NOT NULL AND (o.raw_part IS NULL OR a.payload_hashes[o.raw_part + 1] IS NOT NULL)
    ORDER BY o.phenomenon_start, o.issued_at, o.retention_days`;
  return rows.map((row) =>
    recordFromHistory(registry, row.template, row, row.payload_hashes ?? []),
  );
}

/**
 * A series' readings whose phenomenon starts in [from, to), oldest first,
 * each rebuilt as the stored observation it was written from.
 */
export async function readObservationHistory(
  sql: postgres.Sql,
  registry: Registry,
  key: SeriesKey,
  range: { from: string; to: string },
): Promise<Rec[]> {
  const rows = await sql<(Rec & { template: Rec; payload_hashes: string[] | null })[]>`
    SELECT o.*, d.template, a.payload_hashes, receipt.provenance AS captured_provenance
      FROM conditions.observation_latest l
      JOIN conditions.observation o ON o.series_id = l.series_id
      ${sql.unsafe(HISTORY_JOINS)}
     WHERE l.subject_key = ${key.subjectKey} AND l.property = ${key.property}
       AND l.qualifier_key = ${key.qualifierKey} AND l.source_id = ${key.sourceId}
       AND o.phenomenon_start >= ${range.from} AND o.phenomenon_start < ${range.to}
     ORDER BY o.phenomenon_start, o.issued_at, o.retention_days`;
  return rows.map((row) =>
    recordFromHistory(registry, row.template, row, row.payload_hashes ?? []),
  );
}
