import { createHash } from "node:crypto";
import {
  readingOf,
  type SeriesKey,
  seriesKeyOf,
  templateHash,
  templateOf,
} from "@openconditions/core";
import { jcs, type PropertyEntry, type ValidationResult } from "@openconditions/model";
import type { ColumnSpec } from "./bulk.js";
import type { Population } from "./observation-turnover.js";
import type { ShrinkState } from "./shrink.js";
import type { WriteContext } from "./write-records.js";

export type Rec = Record<string, unknown>;

export interface SeriesTurnover {
  births: number;
  overlap: number;
  products: Record<string, Population>;
  descriptors: number;
  receipts: number;
  /** A sample of what is new: series there were not, and descriptions of those there were. */
  news: string[];
  /** PostgreSQL row bytes for new and revised series, immutable descriptors and receipts, excluding indexes and WAL. */
  bytes: number;
}

export interface ObservationCounts {
  /** Growth of retained metadata on a flow publication. */
  turnover?: SeriesTurnover;
  /** Readings that moved a series' latest row. */
  latest: number;
  /** Readings written to the history partitions. */
  history: number;
  /**
   * Readings the write stored, each once: those that moved a series' latest
   * row and those written to the history alone.
   */
  kept: number;
  /**
   * Readings their series already holds: identical, or for a polled feed's
   * change-only series a restated result or a state older than the one in effect.
   */
  unchanged: number;
  /** Readings not kept as history because their retention window or the look-ahead does not reach them. */
  outsideRetention: number;
  /** Measurements not kept as history because their rollup period has already closed. */
  pastRollup: number;
  /** Readings left out because the operator erased what they are about. */
  erased: number;
  /**
   * Polled series a poll stating all of its source's readings did not state,
   * change-only ones and, from a source restating them, transient ones: ended now.
   */
  ended: number;
  /** What such a poll did not state and stays in effect all the same. Absent when nothing does. */
  withheld?: WithheldSeries;
}

/**
 * Polled change-only series that a complete poll did not state and that stay in effect,
 * because it would end more than half of them and is not believed yet (`noteShrink`).
 */
export interface WithheldSeries {
  /** How many it did not state, of how many in effect. */
  series: number;
  held: number;
  shrink: ShrinkState;
}

/** The poll an observation came from, for its raw-payload reference. */
export interface PollRef {
  fetchId?: number;
  payloadHashes?: readonly string[];
}

/** What a write learns from the rest of its poll. */
export interface ObservationWriteContext extends WriteContext, PollRef {
  /** Features this poll created or changed: a reading about one is written though its result held. */
  changedFeatures?: ReadonlySet<string>;
  /** Where the write's stages add their wall-clock ms, as `readings/<stage>`. */
  stepsMs?: Record<string, number>;
}

/** A polled series a complete poll ended: the subject and property whose fused rows it fed. */
export interface EndedSeries {
  featureId: string | null;
  property: string;
}

/**
 * Seals a write's draft, with its content hash when the caller has it, or
 * validates a record another instance sealed. One per write: the drafts of
 * a write share their site's location and their feed's attribution,
 * validated once.
 */
export type Seal = (draft: Rec, contentHash?: string) => ValidationResult;

/** One series of a write and the drafts of its readings. */
export interface PendingSeries {
  key: SeriesKey;
  drafts: Rec[];
}

/** A reading of a transient property, with its property's entry. */
export interface Transient {
  draft: Rec;
  property: PropertyEntry;
}

/** Stored latest state of a series used to compare incoming drafts. */
export interface Latest {
  series_id: number;
  effective_from: Date;
  since_at: Date;
  result: unknown;
  content_hash: string;
  template_hash: string;
  credit_provenance: unknown;
  baseline: unknown;
  contributor_receipt_id: string | null;
  descriptor_id: string | null;
  expires_at: Date | null;
  /** The reading states a `validUntil`: for a polled series, a complete poll ended it. */
  ended: boolean;
}

/** The digest of what a reading restating a polled series' reading in effect has the same. */
export type RestatesDigest = (result: unknown, credit: unknown, baseline: unknown) => string;

export const SERIES_COLUMNS: ColumnSpec[] = [
  { name: "subject_key", type: "text" },
  { name: "property", type: "text" },
  { name: "qualifier_key", type: "text" },
  { name: "source_id", type: "text" },
  { name: "subject_kind", type: "text" },
  { name: "feature_id", type: "text" },
  { name: "component_key", type: "text" },
  { name: "situation_id", type: "text" },
  { name: "geom", type: "geometry", geometry: true },
  { name: "reading", type: "jsonb" },
  { name: "template", type: "jsonb" },
  { name: "template_hash", type: "text" },
  { name: "contributor_receipt_id", type: "text" },
  { name: "crowd_record_id", type: "text" },
  { name: "access_mode", type: "text" },
  { name: "result_type", type: "text" },
  { name: "value_num", type: "double precision" },
  { name: "value_money", type: "numeric" },
  { name: "value_text", type: "text" },
  { name: "unit", type: "text" },
  { name: "currency", type: "text" },
  { name: "effective_from", type: "timestamptz" },
  { name: "effective_until", type: "timestamptz" },
  { name: "since_at", type: "timestamptz" },
  { name: "expires_at", type: "timestamptz" },
  { name: "retention_days", type: "smallint" },
  { name: "updated_at", type: "timestamptz" },
];

export const SERIES_KEY = ["subject_key", "property", "qualifier_key", "source_id"];

/**
 * What a latest row's update sets when its series template did not change:
 * what a reading can change. The template stays as stored, out of line, and
 * the update carries only its pointer; what the template determines (the
 * subject, its geometry, the access mode) stays as it is. The result type is
 * the registry's, not the template's, so it is set with the reading.
 */
const TEMPLATE_DETERMINED = new Set([
  ...SERIES_KEY,
  "template",
  "template_hash",
  "subject_kind",
  "feature_id",
  "component_key",
  "situation_id",
  "geom",
  "access_mode",
]);
export const READING_COLUMNS_OF_LATEST = SERIES_COLUMNS.filter(
  (c) => !TEMPLATE_DETERMINED.has(c.name),
);

export const HISTORY_COLUMNS: ColumnSpec[] = [
  { name: "descriptor_id", type: "bigint" },
  { name: "series_id", type: "bigint" },
  { name: "retention_days", type: "smallint" },
  { name: "phenomenon_start", type: "timestamptz" },
  { name: "phenomenon_end", type: "timestamptz" },
  { name: "issued_at", type: "timestamptz" },
  { name: "result_time", type: "timestamptz" },
  { name: "valid_until", type: "timestamptz" },
  { name: "fetched_at", type: "timestamptz" },
  { name: "recorded_at", type: "timestamptz" },
  { name: "temporality", type: "text" },
  { name: "aggregation", type: "text" },
  { name: "value_num", type: "double precision" },
  { name: "value_money", type: "numeric" },
  { name: "value_text", type: "text" },
  { name: "value_json", type: "jsonb" },
  { name: "quality", type: "jsonb" },
  { name: "baseline", type: "jsonb" },
  { name: "fetch_id", type: "bigint" },
  { name: "raw_part", type: "smallint" },
  { name: "extra", type: "jsonb" },
];

export const HISTORY_KEY = ["series_id", "phenomenon_start", "issued_at", "retention_days"];

/**
 * Whether a history row a poll sends again says something new. When and in
 * which poll it was fetched does not count, nor where its payload is kept:
 * a reading a feed re-sends unchanged is left as it is.
 */
const READING_COLUMNS = [
  "descriptor_id",
  "phenomenon_end",
  "result_time",
  "valid_until",
  "temporality",
  "aggregation",
  "value_num",
  "value_money",
  "value_text",
  "value_json",
  "quality",
  "baseline",
];
const reading = (table: string) =>
  `(${READING_COLUMNS.map((c) => `${table}.${c}`).join(", ")},
    (${table}.extra #- '{provenance,rawRef}'::text[]) - 'freshness'::text)`;
export const HISTORY_CHANGED = `${reading("observation")} IS DISTINCT FROM ${reading("excluded")}`;

// A map key within one write: none of the four parts holds a NUL.
export const keyString = (k: SeriesKey) =>
  `${k.subjectKey}\u0000${k.property}\u0000${k.qualifierKey}\u0000${k.sourceId}`;

/** The same key for SQL results, including queries scoped to a known source. */
export function seriesRowKey(
  row: Record<"subject_key" | "property" | "qualifier_key", string>,
  sourceId: string,
): string {
  return keyString({
    subjectKey: row.subject_key,
    property: row.property,
    qualifierKey: row.qualifier_key,
    sourceId,
  });
}

const phenomenonStart = (o: Rec): string => {
  const t = o["phenomenonTime"] as { instant?: string; start?: string };
  return t.instant ?? t.start ?? "";
};

export const startOf = (o: Rec) => Date.parse(phenomenonStart(o));

export const effectiveFrom = (record: Rec): string =>
  new Date(phenomenonStart(record)).toISOString();

export const creditProvenance = (record: Rec) => {
  const p = record["provenance"] as Rec;
  return {
    attribution: p["attribution"] ?? null,
    upstream: p["upstream"] ?? [],
    mergedSources: p["mergedSources"] ?? [],
  };
};

export const sameResult = (a: unknown, b: unknown) => jcs(a) === jcs(b);

export const withoutValidity = ({ validUntil: _validUntil, ...rest }: Rec): Rec => rest;

/** An instant as the database compares it; `-infinity` (no issue time) as it is. */
export const instantKey = (t: unknown) => {
  const ms = Date.parse(t as string);
  return Number.isNaN(ms) ? t : ms;
};

/** Names a history row of a series, as built or as the database returns it. */
export const historyRowKey = (seriesId: number, row: Rec) => {
  const ms = (t: unknown) => (t instanceof Date ? t.getTime() : Date.parse(t as string));
  return `${seriesId}/${ms(row["phenomenon_start"])}/${ms(row["issued_at"])}`;
};

/**
 * Digests the result, credit and baseline the comparison in `writeSeries`
 * weighs a restatement by (`sameResult` of each): two digests are equal
 * exactly when all three are, as the canonical text of the three is. A
 * write's readings share their feed's attribution: its text is made once.
 */
export function restatesDigest(): RestatesDigest {
  const texts = new WeakMap<object, string>();
  const canonical = (value: unknown) => {
    if (typeof value !== "object" || value === null) return jcs(value);
    let text = texts.get(value);
    if (text === undefined) {
      text = jcs(value);
      texts.set(value, text);
    }
    return text;
  };
  return (result, credit, baseline) => {
    const { attribution, mergedSources, upstream } = credit as Rec;
    // The canonical text of [result, credit, baseline], credit's keys in order.
    const text = `[${jcs(result)},{"attribution":${canonical(attribution)},"mergedSources":${jcs(mergedSources)},"upstream":${jcs(upstream)}},${jcs(baseline)}]`;
    return createHash("sha256").update(text).digest("base64");
  };
}

/**
 * The latest row of a series, from the reading now in effect. Its template
 * is left out (null) when `storedTemplateHash` says the row already holds it.
 */
export function seriesRowOf(
  record: Rec,
  property: PropertyEntry,
  retentionDays: number | undefined,
  now: string,
  storedTemplateHash?: string,
): Rec {
  const key = seriesKeyOf(record);
  const template = templateOf(record);
  const hash = templateHash(template);
  const subject = record["subject"] as Rec;
  const result = record["result"] as Rec;
  const time = record["phenomenonTime"] as { end?: string };
  const type = result["type"] as string;
  return {
    subject_key: key.subjectKey,
    property: key.property,
    qualifier_key: key.qualifierKey,
    source_id: key.sourceId,
    subject_kind: subject["kind"],
    feature_id: subject["featureId"] ?? null,
    component_key: subject["componentKey"] ?? null,
    situation_id: subject["situationId"] ?? null,
    geom: (record["location"] as Rec)["geometry"] ?? null,
    reading: readingOf(record),
    template: hash === storedTemplateHash ? null : template,
    template_hash: hash,
    contributor_receipt_id: null,
    crowd_record_id: key.sourceId === "crowd" ? record["id"] : null,
    access_mode: (record["provenance"] as Rec)["accessMode"],
    result_type: property.result.type,
    value_num: type === "quantity" || type === "count" ? result["value"] : null,
    value_money: type === "money" ? result["amount"] : null,
    value_text:
      type === "category" ? result["value"] : type === "boolean" ? String(result["value"]) : null,
    unit: (result["unit"] as string | undefined) ?? (result["per"] as string | undefined) ?? null,
    currency: (result["currency"] as string | undefined) ?? null,
    effective_from: effectiveFrom(record),
    effective_until: time.end ?? record["validUntil"] ?? null,
    since_at: record["sinceAt"],
    expires_at: (record["freshness"] as Rec)["expiresAt"] ?? null,
    retention_days: retentionDays ?? null,
    updated_at: now,
  };
}
