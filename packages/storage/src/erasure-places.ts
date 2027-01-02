import { REVISIONED_CLASSES } from "@openconditions/core/server";
import {
  FUSED_SOURCE_IDS,
  featureSubjectKey,
  parseRecordId,
  RECORD_CLASSES,
} from "@openconditions/model";
import { ERASURE_REASON } from "./record-events.js";

/**
 * Every place where the schema names a record by its id. An erasure goes by
 * them in both directions: from the id of a record to the rows that go or change
 * with it, and, where only its digest is known, from the ids the rows hold to
 * the erased ones among them. A table that names records belongs here.
 */

/**
 * What becomes of a row that names an erased record:
 *  - `records`: it is the record, about it or made from it, and ends erased too;
 *  - `history`: an event of one of those, which goes whatever became of the record since;
 *  - `series`: a reading of it, which goes with its past;
 *  - `referring`: a record that only refers to it, which stays without the reference;
 *  - `traces`: what was worked out or noted of it, which is deleted;
 *  - `mentions`: a report that gives its name as evidence, which stays without the name;
 *  - `former`: an earlier revision that was about it or made from it, of a record that moved on
 *    since, which is deleted;
 *  - `past`: an earlier revision or event that referred to it, which stays without the reference.
 */
export type NamingPart =
  "records" | "history" | "series" | "referring" | "traces" | "mentions" | "former" | "past";

/**
 * One place, in SQL. Its conditions take `$1`, the sources (namespaces) the
 * records are of, `$2`, their ids, and, of `traces` alone, `$3`, the keys the
 * readings of these are stored under.
 */
export type NamingPlace = Place & ({ part: Exclude<NamingPart, "past"> } | PastPart);

/** What stays without the reference is written back, so it says which columns its row is found by. */
interface PastPart {
  part: "past";
  /** The id of the record the row is of, and the number of the row among those. */
  key: readonly [id: string, n: string];
}

interface Place {
  table: string;
  /** The class, id and source of the record or series a row `r` is of. */
  row?: { class: string; id: string; source: string };
  /** The rows that count; all where absent. */
  where?: string;
  /** The same for a row `r` of one of `$1`, where looking at every source would read too much. */
  ofSources?: string;
  /** What a row `r` names: a `SELECT` of ids. */
  names: string;
  /** Whether a row `r` names one of `$2`, by an index where there is one. */
  naming: string;
}

const ANY_ID = "ANY($2::text[])";
const relations = (json: string) =>
  `SELECT x.value #>> '{ref,id}' FROM jsonb_array_elements(${json} -> 'relations') x`;
/** The condition under which the record in `json` refers to one of the ids in `$2`. */
const relatesTo = (json: string) =>
  `${json} -> 'relations' @> ANY(ARRAY(
     SELECT jsonb_build_array(jsonb_build_object('ref', jsonb_build_object('id', x)))
       FROM unnest($2::text[]) x))`;

const INPUTS = "'{provenance,derivedFrom,records}'";
const inputs = (json: string) =>
  `SELECT x.value ->> 'id' FROM jsonb_array_elements(${json} #> ${INPUTS}) x`;
const madeFrom = (json: string) =>
  `${json} #> ${INPUTS} @> ANY(ARRAY(
     SELECT jsonb_build_array(jsonb_build_object('id', x)) FROM unnest($2::text[]) x))`;

/** A column that holds an id. */
const column = (name: string) => ({ names: `SELECT r.${name}`, naming: `r.${name} = ${ANY_ID}` });
/** The same beside the column of its class, by which such a table is indexed first. */
const classed = (cls: string, name: string) => ({
  where: `r.${cls} IN (${RECORD_CLASSES.map((one) => `'${one}'`).join(", ")})`,
  ...column(name),
});

const SUBJECT = "'{subject,id}'";
const subject = {
  names: `SELECT r.snapshot #>> ${SUBJECT}`,
  naming: `r.snapshot #>> ${SUBJECT} = ${ANY_ID}`,
};

const STANDS = `r.tombstone_reason IS DISTINCT FROM '${ERASURE_REASON}'`;
const OF_SOURCES = "r.source_id = ANY($1::text[])";

const records = REVISIONED_CLASSES.flatMap((cls): NamingPlace[] => {
  const row = { class: `'${cls}'`, id: "r.id", source: "r.source_id" };
  const revisions = {
    table: `${cls}_revision`,
    ofSources: `r.${cls}_id IN (SELECT s.id FROM conditions.${cls} s WHERE s.source_id = ANY($1::text[]))`,
  };
  return [
    { part: "records", table: cls, row, where: STANDS, ...column("id") },
    {
      // Whoever derives a record keeps the source of what it is made from, with its rights.
      part: "records",
      table: cls,
      row,
      where: `r.origin = 'derived' AND ${STANDS}`,
      ofSources: OF_SOURCES,
      names: inputs("r.record"),
      naming: madeFrom("r.record"),
    },
    {
      // The relations of a record that ended are in no table, and a source relates its own records.
      part: "referring",
      table: cls,
      row,
      where: "r.tombstoned_at IS NOT NULL",
      ofSources: OF_SOURCES,
      names: relations("r.record"),
      naming: relatesTo("r.record"),
    },
    { part: "former", ...revisions, names: inputs("r.snapshot"), naming: madeFrom("r.snapshot") },
    {
      part: "past",
      key: [`${cls}_id`, "revision"],
      ...revisions,
      names: relations("r.snapshot"),
      naming: relatesTo("r.snapshot"),
    },
  ];
});

/** The journal: what peers are told. */
export const EVENTS = "federation_outbox";
const event = { class: "r.record_class", id: "r.record_id", source: "r.source_id" };
const series = { class: "'observation'", id: "r.series_id::text", source: "r.source_id" };
/** Fused readings are made anew with the canonical view, and no source publishes them. */
const PUBLISHED = `r.source_id NOT IN (${FUSED_SOURCE_IDS.map((id) => `'${id}'`).join(", ")})`;

/** The feature in the key of a site's readings, as {@link featureSubjectKey} writes it. */
const SITE = `CASE WHEN r.subject_key LIKE 'feature:%' THEN substr(r.subject_key, 9)
  WHEN r.subject_key LIKE 'feature-v2:%' THEN convert_from(substr(convert_to(substr(r.subject_key,
    13 + length(split_part(r.subject_key, ':', 2))), 'UTF8'), 1,
    split_part(r.subject_key, ':', 2)::integer), 'UTF8') END`;

const trace = (table: string, name: string, cls?: string): NamingPlace => ({
  part: "traces",
  table,
  ...(cls === undefined ? column(name) : classed(cls, name)),
});

/** The source of the record a relation is of; none once that record is gone. */
const RELATING = `(${REVISIONED_CLASSES.map(
  (cls) => `SELECT s.source_id FROM conditions.${cls} s WHERE s.id = r.from_id`,
).join(" UNION ALL ")})`;

export const NAMING_PLACES: readonly NamingPlace[] = [
  ...records,
  {
    part: "records",
    table: "offer",
    row: { class: "'offer'", id: "r.id", source: "r.source_id" },
    where: STANDS,
    ...column("subject_id"),
  },
  {
    part: "history",
    table: EVENTS,
    row: event,
    ...classed("record_class", "record_id"),
  },
  {
    part: "history",
    table: EVENTS,
    row: event,
    where: "r.record_class = 'offer'",
    ...subject,
  },
  { part: "former", table: "offer_revision", ...subject },
  {
    part: "history",
    table: EVENTS,
    row: event,
    where: `r.snapshot #> ${INPUTS} IS NOT NULL`,
    names: inputs("r.snapshot"),
    naming: madeFrom("r.snapshot"),
  },
  {
    part: "past",
    key: ["record_id", "seq"],
    table: EVENTS,
    ofSources: OF_SOURCES,
    names: relations("r.snapshot"),
    naming: relatesTo("r.snapshot"),
  },
  {
    part: "series",
    table: "observation_latest",
    row: series,
    where: PUBLISHED,
    ...column("feature_id"),
  },
  {
    part: "series",
    table: "observation_latest",
    row: series,
    where: PUBLISHED,
    names: "SELECT r.situation_id",
    // The series' key is indexed, the situation is not.
    naming: "r.subject_key = ANY(ARRAY(SELECT 'situation:' || x FROM unnest($2::text[]) x))",
  },
  {
    part: "referring",
    table: "record_relation",
    row: { class: "r.from_class", id: "r.from_id", source: RELATING },
    ...column("to_id"),
    where: `EXISTS ${RELATING}`,
  },
  // A relation can outlive the record it is of.
  trace("record_relation", "from_id", "from_class"),
  trace("record_relation", "to_id", "to_class"),
  trace("record_segment", "record_id", "record_class"),
  trace("record_binding", "record_id", "record_class"),
  trace("binding_queue", "record_id", "record_class"),
  trace("report_evidence", "record_id", "record_class"),
  trace("sub_claim", "subject_id", "subject_class"),
  trace("feature_link", "a_id"),
  trace("feature_link", "b_id"),
  trace("observation_revision", "feature_id"),
  trace("travel_time_binding", "feature_id"),
  {
    // A publisher's own clock of an item is kept under the id that the item's record has of it.
    part: "traces",
    table: "report_clock",
    ofSources: OF_SOURCES,
    names: "SELECT 'oc:situation:' || r.source_id || ':' || r.item_id",
    naming: `'oc:situation:' || r.source_id || ':' || r.item_id = ${ANY_ID}`,
  },
  ...["sensor_segment", "sensor_match_failure", "sensor_baseline"].map(
    (table): NamingPlace => ({
      part: "traces",
      table,
      names: `SELECT ${SITE}`,
      naming: "r.subject_key = ANY($3::text[])",
    }),
  ),
  {
    part: "mentions",
    table: "report_evidence",
    where: "r.details ? 'merged'",
    names: "SELECT r.details ->> 'merged'",
    naming: `r.details ->> 'merged' = ${ANY_ID}`,
  },
  {
    part: "mentions",
    table: "report_evidence",
    where: "r.details ? 'matchedRecord'",
    names: "SELECT r.details #>> '{matchedRecord,id}'",
    naming: `r.details #>> '{matchedRecord,id}' = ${ANY_ID}`,
  },
];

export const namespacesOf = (ids: readonly string[]) => [
  ...new Set(ids.map((id) => parseRecordId(id)?.namespace ?? "")),
];

/** The parameters of a statement on {@link NAMING_PLACES} that looks for `ids` in what is of `sources`. */
export const namingValues = (
  ids: readonly string[],
  sources: readonly string[] = namespacesOf(ids),
): [string[], string[], string[]] => [
  [...sources],
  [...ids],
  ids.map((id) => featureSubjectKey(id)),
];

/** The conditions of a place under which a row `r` counts and names one of `$2`. */
export const conditionsOf = ({ where, ofSources, naming }: NamingPlace): string =>
  [where, ofSources, naming].filter((part) => part !== undefined).join(" AND ");

/**
 * Selects the ids held anywhere of records whose erasure stands, each once. Of an
 * erased id only a digest is kept, and `$1`, the sources that have erasures, saves
 * digesting the ids of every other. What peers sent is left out: that goes by the
 * digests themselves (`conditions.peer_erasure`).
 */
export const HELD_ERASED = `
  SELECT DISTINCT held.id FROM (
    ${NAMING_PLACES.map(({ table, where, ofSources, names }) => {
      const counts = [where, ofSources].filter((part) => part !== undefined).join(" AND ");
      return `SELECT n.id FROM conditions.${table} r CROSS JOIN LATERAL (${names}) n(id)
        ${counts === "" ? "" : `WHERE ${counts}`}`;
    }).join("\n    UNION ALL ")}) held
   WHERE split_part(held.id, ':', 3) = ANY($1::text[])
     AND encode(sha256(convert_to(held.id, 'UTF8')), 'hex') IN (
       SELECT record_id_hash FROM conditions.federation_tombstone WHERE peer_instance_id = '')
   ORDER BY 1`;
