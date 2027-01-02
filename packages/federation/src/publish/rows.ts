import { CROWD_SOURCE_ID, recordMayTake, recordWithheld } from "@openconditions/core";
import type { RecordClass } from "@openconditions/model";
import type postgres from "postgres";
import { boxesOf } from "../contract/area.js";
import { type PublishedRecord, projectRecord } from "../contract/project.js";
import { admittedEvidence, type Selection } from "../contract/selection.js";
import type { PublishedSource } from "./grants.js";

/**
 * How the stored rows of each class are walked: in the order they were
 * inserted, by the index on (source, position), with the source version of
 * each change read on the way.
 */

type Tx = postgres.TransactionSql;

/** How far past the publisher's clock an observation may begin and still be one. */
const FUTURE_SKEW_SEC = 60;

/** Rows of an area read before it is given up on proving that none is the source's. */
const PROBE_ROWS = 2048;

interface ClassRows {
  table: string;
  position: string;
  sequence: string;
  /** What a grant is held against, as the row's record. */
  record: string;
}

const EVIDENCE = `jsonb_build_object('evidence', jsonb_build_object('state', r.evidence_state,
  'confidenceScore', r.confidence_score, 'routingEligible', false, 'corroborations', r.corroborations))`;

const ROWS: Record<RecordClass, ClassRows> = {
  situation: {
    table: "situation",
    position: "position",
    sequence: "situation_position_seq",
    record: "conditions.federation_situation_snapshot(r)",
  },
  feature: {
    table: "feature",
    position: "position",
    sequence: "feature_position_seq",
    record: "r.record",
  },
  offer: {
    table: "offer",
    position: "position",
    sequence: "offer_position_seq",
    record: "r.record",
  },
  observation: {
    table: "observation_latest",
    position: "series_id",
    sequence: "observation_latest_series_id_seq",
    record: `conditions.observation_record(r.template, r.reading)
      || CASE WHEN r.evidence_state IS NULL THEN '{}'::jsonb ELSE ${EVIDENCE} END`,
  },
};

/** Binds values as they are named, for a statement assembled from parts. */
function parameters() {
  const values: unknown[] = [];
  return {
    values: values as never[],
    p: (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    },
  };
}

type Bind = (value: unknown) => string;

/** Whether the row's kind and place are the selection's: the part of it that a row keeps when it ends. */
function fits(cls: RecordClass, selection: Selection, p: Bind): string {
  const kinds = cls === "observation" ? selection.properties : selection.kinds;
  const clauses = [
    ...(kinds === undefined
      ? []
      : [`r.${cls === "observation" ? "property" : "kind"} = ANY(${p(kinds)}::text[])`]),
    ...(selection.area === undefined ? [] : [`(${overlaps("r.geom", selection.area, p)})`]),
  ];
  return clauses.length === 0 ? "true" : clauses.join(" AND ");
}

const overlaps = (geom: string, area: NonNullable<Selection["area"]>, p: Bind): string =>
  boxesOf(area)
    .map((box) => `${geom} && ST_MakeEnvelope(${box.map(p).join(", ")}, 4326)`)
    .join(" OR ");

/** Renewals carry no geometry for the full projection to check. Test the shape here. */
function renewedInArea(selection: Selection, since: string, p: Bind): string {
  const renewed = `r.deadline_version > ${since}::bigint`;
  if (selection.area === undefined) return renewed;
  const meets = boxesOf(selection.area)
    .map((box) => `ST_Intersects(r.geom, ST_MakeEnvelope(${box.map(p).join(", ")}, 4326))`)
    .join(" OR ");
  return `CASE WHEN ${renewed} AND r.publication_version <= ${since}::bigint THEN ${meets} ELSE false END`;
}

/** Whether the row stands and may leave this instance, wherever and whatever it is. */
function stands(
  cls: RecordClass,
  selection: Selection,
  withheld: PublishedSource["withheld"],
  p: Bind,
): string {
  const clauses = ["r.access_mode = 'bulk'"];
  if (cls !== "observation") {
    clauses.push("r.tombstoned_at IS NULL", recordMayTake("r", "copy"));
  } else if (recordWithheld(withheld, "derived", "copy")) {
    // A series has its origin in its template alone, which is read only where the source asks for it.
    clauses.push("r.template #>> '{provenance,origin}' IS DISTINCT FROM 'derived'");
  }
  if (selection.source === CROWD_SOURCE_ID && (cls === "situation" || cls === "observation")) {
    clauses.push(`r.evidence_state = ANY(${p(admittedEvidence(selection))}::text[])`);
  }
  return clauses.join(" AND ");
}

/** An observed reading that begins after `at`: not one yet, whatever is written meanwhile. */
const upcoming = (cls: RecordClass, at: string): string =>
  cls === "observation"
    ? `r.effective_from > ${at}::timestamptz + interval '${FUTURE_SKEW_SEC} seconds'
         AND r.template ->> 'temporality' <> 'forecast'`
    : "false";

/**
 * A row past its own deadline at `at`, for a reading also past the end it states,
 * as `currentReadingClauses` has it: its source may still renew it or state it
 * anew, and nobody is given it until then.
 */
const lapsed = (cls: RecordClass, at: string): string =>
  cls === "observation"
    ? `(r.expires_at <= ${at}::timestamptz OR (r.reading ->> 'validUntil')::timestamptz <= ${at}::timestamptz)`
    : `r.expires_at <= ${at}::timestamptz`;

/** The record a grant's holder is given of a stored one, by today's rights, or undefined when none. */
export const given = (
  record: PublishedRecord,
  selection: Selection,
  source: PublishedSource,
): PublishedRecord | undefined =>
  recordWithheld(source.withheld, record.provenance.origin, "copy")
    ? undefined
    : projectRecord(record, selection, { federateExtras: source.extrasFederate });

/** The highest position any row of the class was given, whether its insertion has committed or not. */
export async function readFence(tx: Tx, cls: RecordClass): Promise<number> {
  const [row] = await tx<{ last: string | null }[]>`
    SELECT pg_sequence_last_value(${`conditions.${ROWS[cls].sequence}`}::regclass)::text AS last`;
  return Number(row?.last ?? 0);
}

/**
 * Whether the area holds none of the source's rows of the class, proved by the
 * spatial index alone: every row whose box meets it was read and none is the
 * source's. False proves nothing: the area may hold too many of other
 * sources' to say. A row without a place is in no area.
 */
export async function provenApart(
  tx: Tx,
  cls: RecordClass,
  selection: Selection,
): Promise<boolean> {
  if (selection.area === undefined) return false;
  for (const box of boxesOf(selection.area)) {
    const { values, p } = parameters();
    const [row] = await tx.unsafe<{ seen: number; found: boolean | null }[]>(
      `SELECT count(*)::int AS seen, bool_or(near.source_id = ${p(selection.source)}) AS found
         FROM (SELECT r.source_id FROM conditions.${ROWS[cls].table} r
                WHERE r.geom && ST_MakeEnvelope(${box.map(p).join(", ")}, 4326)
                LIMIT ${PROBE_ROWS}) near`,
      values,
    );
    if (row === undefined || row.seen >= PROBE_ROWS || row.found === true) return false;
  }
  return true;
}

/** What the subscriber last covered, and when. */
interface ScanBase {
  version: number;
  /** Rows after it came later: the subscriber never had them. */
  fence: number;
  at: string;
}

export interface ScanQuery {
  cls: RecordClass;
  selection: Selection;
  /** What the source withholds, as the page's snapshot has it. */
  withheld: PublishedSource["withheld"];
  after: number;
  fence: number;
  /** Rows examined at most. */
  limit: number;
  /** The rows of one repair unit. */
  unit: number;
  at: string;
  /** What to tell the changes since; null to state everything. */
  base: ScanBase | null;
}

/** A row a page has something to say of. */
interface ScannedRow {
  at: number;
  unit: number;
  version: number;
  /**
   * `body`: it is in the grant and is to be stated. `renewal`: only its
   * deadline moved. `end`: it was in the grant and is not.
   */
  say: "body" | "renewal" | "end";
  expiresAt: string | null;
}

export interface Scan {
  examined: number;
  /** The last position examined; the fence when nothing is left before it. */
  through: number;
  /** Each unit's last position, and whether it has to be stated whole. */
  units: { unit: number; through: number; whole: boolean }[];
  rows: ScannedRow[];
  /** When the earliest reading not yet one begins to be. */
  boundary: string | null;
}

/**
 * Examines the next rows of a class and says which of them a page has to
 * speak of, reading no record. Of a row that is not in the grant:
 *  - one inserted after the subscriber's fence was never told to it: nothing;
 *  - one of the grant's kind and place whose standing changed since the base
 *    was last told as such: its position ended;
 *  - a series whose reading was replaced by one that is yet to begin: what
 *    was told of it holds no more, so its position ended too;
 *  - one that moved, or changed what it is, since: whether it was in the
 *    grant cannot be told from the row, so its whole unit is stated.
 * A row past its own deadline is still in the grant until its source ends it:
 * a change of it is told as an end, and a renewal when its source extends it.
 */
export async function scanRows(tx: Tx, q: ScanQuery): Promise<Scan> {
  const { table, position } = ROWS[q.cls];
  const { values, p } = parameters();
  const at = p(q.at);
  const since = p(q.base?.version ?? -1);
  const [row] = await tx.unsafe<
    {
      examined: number;
      through: string | null;
      boundary: string | null;
      units: [number, number, boolean][] | null;
      rows: [number, number, number, ScannedRow["say"], string | null][] | null;
    }[]
  >(
    `WITH seen AS MATERIALIZED (
       SELECT r.${position} AS at, (row_number() OVER (ORDER BY r.${position}) - 1) / ${p(q.unit)}::int AS unit,
              GREATEST(r.publication_version, r.deadline_version) AS version,
              r.publication_version > ${since}::bigint AS written,
              r.selection_version > ${since}::bigint AS reselected,
              ${renewedInArea(q.selection, since, p)} AS renewed,
              r.expires_at,
              COALESCE(${fits(q.cls, q.selection, p)}, false) AS fits,
              (${stands(q.cls, q.selection, q.withheld, p)}) IS TRUE AS stands,
              ${upcoming(q.cls, at)} AS upcoming,
              (${lapsed(q.cls, at)}) IS TRUE AS lapsed,
              ${
                q.cls === "observation" ? upcoming(q.cls, p(q.base?.at ?? q.at)) : "false"
              } AS begun,
              ${q.cls === "observation" ? "r.effective_from" : "NULL::timestamptz"} AS begins
         FROM conditions.${table} r
        WHERE r.source_id = ${p(q.selection.source)}
          AND r.${position} > ${p(q.after)}::bigint AND r.${position} <= ${p(q.fence)}::bigint
        ORDER BY r.${position} LIMIT ${p(q.limit)}::int
     ), judged AS (
       SELECT s.*, fits AND stands AND NOT upcoming AS member,
              ${
                q.base === null
                  ? "true"
                  : `bool_or(reselected AND NOT fits AND at <= ${p(q.base.fence)}::bigint) OVER (PARTITION BY unit)`
              } AS whole
         FROM seen s
     ), said AS (
       SELECT at, unit, version, expires_at,
              CASE WHEN whole THEN CASE WHEN member AND NOT lapsed THEN 'body' END
                   WHEN member AND (written OR begun) AND NOT lapsed THEN 'body'
                   WHEN member AND renewed AND NOT written AND NOT lapsed THEN 'renewal'
                   WHEN (CASE WHEN member THEN written OR (renewed AND lapsed)
                              ELSE (reselected OR (upcoming AND written)) AND fits END)
                        AND at <= ${p(q.base?.fence ?? 0)}::bigint THEN 'end' END AS say
         FROM judged
     )
     SELECT (SELECT count(*)::int FROM seen) AS examined, (SELECT max(at)::text FROM seen) AS through,
            (SELECT conditions.iso_instant(min(begins) - interval '${FUTURE_SKEW_SEC} seconds')
               FROM judged WHERE upcoming AND fits AND stands) AS boundary,
            (SELECT json_agg(json_build_array(unit, last, whole) ORDER BY unit)
               FROM (SELECT unit, max(at) AS last, bool_or(whole) AS whole FROM judged GROUP BY unit) u) AS units,
            (SELECT json_agg(json_build_array(at, unit, version, say, conditions.iso_instant(expires_at)) ORDER BY at)
               FROM said WHERE say IS NOT NULL) AS rows`,
    values,
  );
  const examined = row?.examined ?? 0;
  const finished = examined < q.limit;
  const units = (row?.units ?? []).map(([unit, through, whole]) => ({ unit, through, whole }));
  return {
    examined,
    through: finished ? q.fence : Number(row?.through ?? q.fence),
    units,
    rows: (row?.rows ?? []).map(([rowAt, unit, version, say, expiresAt]) => ({
      at: rowAt,
      unit,
      version,
      say,
      expiresAt,
    })),
    boundary: row?.boundary ?? null,
  };
}

/**
 * The records at the given positions of a source that a grant's holder may
 * have, as they stand in this snapshot at `at` and as they are sent. Whether a
 * walk came to them or they were asked for by name, they are given here or
 * nowhere.
 */
export async function loadGiven(
  tx: Tx,
  cls: RecordClass,
  { selection, source }: { selection: Selection; source: PublishedSource },
  positions: readonly number[],
  at: string,
): Promise<Map<number, { version: number; record: PublishedRecord }>> {
  if (positions.length === 0) return new Map();
  const { table, position, record } = ROWS[cls];
  const { values, p } = parameters();
  const now = p(at);
  const rows = await tx.unsafe<{ at: string; version: string; record: PublishedRecord }[]>(
    `SELECT r.${position}::text AS at, GREATEST(r.publication_version, r.deadline_version)::text AS version,
            ${record} AS record
       FROM conditions.${table} r
      WHERE r.source_id = ${p(source.id)} AND r.${position} = ANY(${p(positions)}::bigint[])
        AND ${fits(cls, selection, p)} AND ${stands(cls, selection, source.withheld, p)}
        AND NOT (${upcoming(cls, now)}) AND (${lapsed(cls, now)}) IS NOT TRUE`,
    values,
  );
  return new Map(
    rows.flatMap((row) => {
      const shown = given(row.record, selection, source);
      return shown === undefined
        ? []
        : [[Number(row.at), { version: Number(row.version), record: shown }] as const];
    }),
  );
}
