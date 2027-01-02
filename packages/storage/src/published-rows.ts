import type { Erasures, RevisionedClass } from "@openconditions/core/server";
import {
  type ColumnSpec,
  insertInto,
  type PublishedTable,
  type Sql,
  serializeBatch,
  updateIn,
  upsertClause,
  type Written,
  writeBatches,
} from "./bulk.js";
import type { SourcePublication } from "./publication.js";

/**
 * Every write of a row a reader can see: the records and the latest readings.
 * Each stamps what it changes with the source's version
 * ({@link SourcePublication.write}) and touches no row it would leave as it
 * is, so a version always stands for a change.
 */

type Rec = Record<string, unknown>;

/** A source id as an SQL literal. */
const literal = (sourceId: string) => `'${sourceId.replaceAll("'", "''")}'`;

/** The columns a change stamps, all three on a new row. */
const stamps = (version: number) => ({
  publication_version: version,
  selection_version: version,
  deadline_version: version,
});

/**
 * What decides who may see a record, of the row aliased `row`: see
 * `selection_version`. Its evidence is written apart ({@link storeEvidence}).
 */
const recordSelection = (row: string) =>
  `(${row}.geom, ${row}.kind, ${row}.domain, ${row}.privacy_class, ${row}.access_mode,
    ${row}.instance_id, ${row}.tombstoned_at IS NULL,
    ${row}.record #> '{provenance,attribution}', ${row}.record #> '{provenance,upstream}')`;

/** `selection_version` as `version` where `changed` holds, else as it was. */
const reselected = (table: string, version: number, changed: string) =>
  `selection_version = CASE WHEN ${changed} THEN ${version} ELSE ${table}.selection_version END`;

/**
 * Refuses a write that met a row of another source, whatever the drafts said of
 * themselves: nothing of the transaction stays.
 */
function assertOwn(written: { count: number }, rows: number, table: string, sourceId: string) {
  if (written.count !== rows) {
    throw new Error(
      `${rows - written.count} ${table} row(s) written for ${sourceId} are another source's`,
    );
  }
}

/**
 * Refuses a write of what the operator erased. The writers leave it out before
 * they come here ({@link Erasures.cover}); one that forgot to stores nothing.
 */
async function assertAdmitted(
  publication: SourcePublication,
  rows: readonly Rec[],
  recordOf: (row: Rec) => Rec,
  table: string,
): Promise<void> {
  const erasures = await publication.erasures();
  if (!erasures.none && rows.some((row) => erasures.concern(recordOf(row)))) {
    throw new Error(`a ${table} row the operator erased was about to be written`);
  }
}

/** Inserts or replaces whole records of one source and class, and never one of another source. */
export async function upsertRecords(
  publication: SourcePublication,
  sourceId: string,
  cls: RevisionedClass,
  columns: readonly ColumnSpec[],
  rows: readonly Rec[],
): Promise<void> {
  if (rows.length === 0) return;
  await assertAdmitted(publication, rows, (row) => row["record"] as Rec, cls);
  const moved = `${recordSelection(cls)} IS DISTINCT FROM ${recordSelection("excluded")}`;
  const written = await publication.write(sourceId, (version) =>
    insertInto(publication.tx, cls, columns, rows, {
      constants: stamps(version),
      conflict: `${upsertClause(["id"], columns)}, publication_version = ${version},
        ${reselected(cls, version, moved)}
        WHERE ${cls}.source_id = excluded.source_id`,
    }),
  );
  assertOwn(written, rows.length, cls, sourceId);
}

const TOMBSTONE_COLUMNS: ColumnSpec[] = [
  { name: "record", type: "jsonb" },
  { name: "revision", type: "integer" },
  { name: "recorded_at", type: "timestamptz" },
  { name: "tombstone_reason", type: "text" },
  { name: "tombstoned_at", type: "timestamptz" },
];

/** The columns that repeat what a record said, or what was made of it, emptied once it is erased. */
const SAID_IN = ["geom", "country", "subdivision", "expires_at"];
const SAID_BY: Record<RevisionedClass, readonly string[]> = {
  situation: [
    ...["valid_from", "valid_to", "group_id", "severity_level"],
    ...["evidence_state", "confidence_score", "flagged_at"],
  ],
  feature: [],
  offer: ["component_key", "valid_from", "valid_to", "min_price", "max_price"],
};
/** The same of columns that always say something, each with what says nothing. */
const SAID_ALWAYS: Record<RevisionedClass, readonly string[]> = {
  situation: [
    ...["severity", "certainty", "validity_status"].map((column) => `${column} = 'unknown'`),
    ...["planned = false", "routing_eligible = false", "corroborations = 0"],
  ],
  feature: ["lifecycle = 'unknown'"],
  offer: ["subject_id = ''", "currency = ''"],
};
const unsaid = (cls: RevisionedClass) =>
  [...[...SAID_IN, ...SAID_BY[cls]].map((column) => `${column} = NULL`), ...SAID_ALWAYS[cls]].join(
    ", ",
  );

/** Marks records of one source and class ended; an erased one also loses what its columns said. */
export async function endRecords(
  publication: SourcePublication,
  sourceId: string,
  cls: RevisionedClass,
  rows: readonly Rec[],
  erased: boolean,
): Promise<void> {
  if (rows.length === 0) return;
  const written = await publication.write(sourceId, (version) =>
    updateIn(publication.tx, cls, { name: "id", type: "text" }, TOMBSTONE_COLUMNS, rows, {
      constants: { publication_version: version, selection_version: version },
      where: `t.source_id = ${literal(sourceId)}`,
      ...(erased ? { set: unsaid(cls) } : {}),
    }),
  );
  assertOwn(written, rows.length, cls, sourceId);
}

const REWRITTEN_COLUMNS: ColumnSpec[] = [
  { name: "record", type: "jsonb" },
  { name: "revision", type: "integer" },
  { name: "recorded_at", type: "timestamptz" },
  { name: "content_hash", type: "text" },
];

/** Replaces what records of one source and class state, where nothing a reader selects by changes. */
export async function restateRecords(
  publication: SourcePublication,
  sourceId: string,
  cls: RevisionedClass,
  rows: readonly Rec[],
): Promise<void> {
  if (rows.length === 0) return;
  const written = await publication.write(sourceId, (version) =>
    updateIn(publication.tx, cls, { name: "id", type: "text" }, REWRITTEN_COLUMNS, rows, {
      constants: { publication_version: version },
      where: `t.source_id = ${literal(sourceId)}`,
    }),
  );
  assertOwn(written, rows.length, cls, sourceId);
}

/** A record or series and the instant it now lapses at, null for never. */
export interface Deadline {
  key: string | number;
  expiresAt: string | null;
}

/**
 * Moves the deadlines of rows whose content stands, in the column and in the
 * stored text alike. An earlier deadline takes something away, so it is a
 * change like any other; a later one only says the row holds for longer
 * (`deadline_version`). A reading moved by a poll is dated by it (`now`): a fusion
 * it is in lapses with it, and is refreshed for that as for a new one.
 */
export async function moveDeadlines(
  publication: SourcePublication,
  sourceId: string,
  table: PublishedTable,
  deadlines: readonly Deadline[],
  now?: string,
): Promise<void> {
  if (deadlines.length === 0) return;
  const dated = table === "observation_latest" && now !== undefined;
  const [key, type, json] =
    table === "observation_latest" ? ["series_id", "bigint", "reading"] : ["id", "text", "record"];
  await publication.write(sourceId, async (version) => {
    let count = 0;
    for (const batch of writeBatches(deadlines)) {
      const moved = await publication.tx.unsafe(
        `UPDATE conditions.${table} r
            SET expires_at = n.expires_at,
                ${json} = CASE WHEN n.expires_at IS NULL
                  THEN r.${json} #- '{freshness,expiresAt}'
                  ELSE jsonb_set(r.${json}, '{freshness,expiresAt}', to_jsonb(n.expires_text)) END,
                publication_version = CASE
                  WHEN COALESCE(n.expires_at, 'infinity') < COALESCE(r.expires_at, 'infinity')
                  THEN ${version} ELSE r.publication_version END,
                deadline_version = ${version}${dated ? ", updated_at = $3" : ""}
           FROM (SELECT x.key, x.expires_at::timestamptz AS expires_at, x.expires_at AS expires_text
                   FROM jsonb_to_recordset($1::text::jsonb) AS x(key ${type}, expires_at text)) n
          WHERE r.${key} = n.key AND r.source_id = $2
            AND (r.expires_at IS DISTINCT FROM n.expires_at
              OR r.${json} #>> '{freshness,expiresAt}' IS DISTINCT FROM n.expires_text)`,
        [
          await serializeBatch(
            publication.tx,
            batch.map((d) => ({ key: d.key, expires_at: d.expiresAt })),
          ),
          sourceId,
          ...(dated ? [now] : []),
        ],
      );
      count += moved.count;
    }
    return { count };
  });
}

/** What the crowd's evidence makes of a report: how far it is believed, and until when. */
export interface EvidenceSummary {
  state: string;
  confidenceScore: number;
  corroborations: number;
  expiresAt: string;
}

/** Writes a crowd report's evidence beside it, and its lifetime with it. Returns whether anything changed. */
export async function storeEvidence(
  publication: SourcePublication,
  sourceId: string,
  target: { situation: string; routingEligible: boolean } | { seriesId: string },
  evidence: EvidenceSummary,
): Promise<boolean> {
  const situation = "situation" in target;
  const [table, key, json] = situation
    ? ["situation", "id = $1", "record"]
    : ["observation_latest", "series_id = $1::bigint", "reading"];
  const columns = [
    "evidence_state",
    "confidence_score",
    "corroborations",
    "expires_at",
    ...(situation ? ["routing_eligible"] : []),
  ];
  const values = [
    "$2::text",
    "$3::double precision",
    "$4::integer",
    "$5::timestamptz",
    ...(situation ? ["$6::boolean"] : []),
  ];
  const written = await publication.write(sourceId, (version) =>
    publication.tx.unsafe(
      `UPDATE conditions.${table}
          SET ${columns.map((c, i) => `${c} = ${values[i]}`).join(", ")},
              ${json} = jsonb_set(${json}, '{freshness,expiresAt}', to_jsonb($${values.length + 2}::text)),
              publication_version = ${version},
              ${reselected(table as string, version, "evidence_state IS DISTINCT FROM $2::text")}
        WHERE ${key} AND (${columns.join(", ")}) IS DISTINCT FROM (${values.join(", ")})`,
      [
        situation ? target.situation : target.seriesId,
        evidence.state,
        evidence.confidenceScore,
        evidence.corroborations,
        evidence.expiresAt,
        ...(situation ? [target.routingEligible] : []),
        evidence.expiresAt,
      ],
    ),
  );
  return written.count > 0;
}

const SERIES_ID: ColumnSpec = { name: "series_id", type: "bigint" };

/**
 * Inserts latest readings with their templates, or replaces those of series
 * stored already. `conflict` is the rest of the `DO UPDATE`: further
 * assignments, and what a stored row must be like to be replaced.
 */
export async function upsertSeries<R extends Rec>(
  publication: SourcePublication,
  sourceId: string,
  key: readonly string[],
  columns: readonly ColumnSpec[],
  rows: readonly Rec[],
  { set = "", where = "", returning }: { set?: string; where?: string; returning: string },
): Promise<Written<R>> {
  const subjectOf = (row: Rec) => ({
    subject: { featureId: row["feature_id"], situationId: row["situation_id"] },
  });
  await assertAdmitted(publication, rows, subjectOf, "observation_latest");
  return publication.write(sourceId, (version) =>
    insertInto<R>(publication.tx, "observation_latest", columns, rows, {
      constants: stamps(version),
      conflict: `${upsertClause(key, columns)}, publication_version = ${version},
        ${reselected(
          "observation_latest",
          version,
          "observation_latest.template_hash IS DISTINCT FROM excluded.template_hash",
        )}${set === "" ? "" : `, ${set}`}
        ${where === "" ? "" : `WHERE ${where}`}`,
      returning,
    }),
  );
}

/** Updates latest readings whose templates stand, found by series id. */
export function updateSeries<R extends Rec>(
  publication: SourcePublication,
  sourceId: string,
  columns: readonly ColumnSpec[],
  rows: readonly Rec[],
  returning = "",
): Promise<Written<R>> {
  return publication.write(sourceId, (version) =>
    updateIn<R>(publication.tx, "observation_latest", SERIES_ID, columns, rows, {
      constants: { publication_version: version },
      where: `t.source_id = ${literal(sourceId)}`,
      returning,
    }),
  );
}

/**
 * Deletes rows of one source and says so to its readers: rows that were over
 * (`ended`) leave a gap only for a reader that had not read how they ended,
 * rows that still stood leave with a version of their own.
 */
export async function removeRows<R extends Rec = Rec>(
  publication: SourcePublication,
  sourceId: string,
  table: PublishedTable,
  keys: readonly string[],
  { ended, returning = "" }: { ended: boolean; returning?: string },
): Promise<R[]> {
  if (keys.length === 0) return [];
  const [key, type] = table === "observation_latest" ? ["series_id", "bigint"] : ["id", "text"];
  const rows = await publication.tx.unsafe<(R & { stamped: string })[]>(
    `DELETE FROM conditions.${table} WHERE ${key} = ANY($1::${type}[]) AND source_id = $2
     RETURNING GREATEST(publication_version, deadline_version)::text AS stamped
       ${returning === "" ? "" : `, ${returning}`}`,
    [keys as string[], sourceId],
  );
  if (rows.length === 0) return [];
  if (ended) {
    await publication.forget(
      sourceId,
      rows.reduce((last, row) => Math.max(last, Number(row.stamped)), 0),
    );
  } else {
    await publication.reset(sourceId);
  }
  return rows;
}

/** Inserts or replaces fused readings: this instance's own, which no source publishes. */
export async function writeFusedRows(
  sql: Sql,
  columns: readonly ColumnSpec[],
  rows: readonly Rec[],
  conflict: string,
): Promise<void> {
  await insertInto(sql, "observation_latest", columns, rows, { conflict });
}
