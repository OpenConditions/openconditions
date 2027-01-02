import {
  ACCESS_MODES,
  EVIDENCE_STATES,
  enumCheckSql,
  FUSED_SOURCE_IDS,
} from "@openconditions/model";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  primaryKey,
  smallint,
  text,
  unique,
} from "drizzle-orm/pg-core";
import { conditionsSchema, geometry, receiptIndexes, tstz } from "./columns.js";

/** Immutable versioned display receipts shared by actual acquired readings. Never catalogue-backfilled. */
export const contributorReceipt = conditionsSchema.table("contributor_receipt", {
  id: text("id").primaryKey(),
  version: smallint("version").notNull(),
  contributors: jsonb("contributors").notNull(),
  /** Captured rights and publisher evidence; never reconstructed from the latest series. */
  provenance: jsonb("provenance"),
  createdAt: tstz("created_at").notNull().defaultNow(),
});

/**
 * The immutable part of each retained reading. Share it within the series
 * until its descriptor or captured credit changes. The raw partitions own
 * these rows, independently of the current reading.
 */
export const observationDescriptor = conditionsSchema.table(
  "observation_descriptor",
  {
    id: bigint("id", { mode: "bigint" }).primaryKey().generatedByDefaultAsIdentity(),
    seriesId: bigint("series_id", { mode: "bigint" }).notNull(),
    templateHash: text("template_hash").notNull(),
    receiptId: text("receipt_id").notNull(),
    template: jsonb("template").notNull(),
    // Same location key as sensor_segment. Compute it once per descriptor,
    // not once per measurement when closing an hour.
    locationHash: text("location_hash").generatedAlwaysAs(sql`md5((template->'location')::text)`),
  },
  (t) => [
    index("observation_descriptor_receipt_hash_idx").on(sql`hashtext(${t.receiptId})`),
    unique("observation_descriptor_series_id_template_hash_receipt_id_key").on(
      t.seriesId,
      t.templateHash,
      t.receiptId,
    ),
  ],
);

/**
 * The series registry and the reading in effect now, one row per subject,
 * property, qualifiers and source. `series_id` keys the compact history in
 * `conditions.observation`, which stores only what varies between readings;
 * `template` holds what does not (location, subject, qualifiers, provenance
 * without the raw reference) for the current reading only.
 * The reading in effect is kept the same way: `reading` is the stored record
 * minus its template (`readingOf`), and the record is
 * `conditions.observation_record(template, reading)` (`recordOf` in code).
 * The template is stored out of line (`STORAGE EXTERNAL`,
 * `toast_tuple_target = 1200`, the reading `STORAGE MAIN`) and written only
 * when `template_hash` changes, so an update of a reading rewrites a few
 * hundred bytes, not the record.
 * Crowd rows (source `crowd`) and the fused rows sit beside the per-source
 * rows. A subject's `@fused` row is fused from every candidate; when one of
 * its contributors is not public, a `@fused-public` row holds the fusion of
 * the public candidates (when there is one). `fused_public` is true on the
 * fused row the public scope reads (an all-public `@fused`, or the
 * `@fused-public` beside it), false on a `@fused` row with a contributor
 * that is not public, and null on every other row. A crowd row carries the
 * evidence summary of the report it holds, materialised from its `report_evidence` ledger as a crowd
 * situation's is.
 *
 * The migrations set `fillfactor = 50` to leave space for heap-only updates (HOT). The BRIN on `effective_from` permits HOT updates to flow readings, whose `value_num` and `reading` have no index. Changes to `value_text` or `expires_at` update their indexes less often. Page pruning reclaims space after HOT updates, so the migrations raise the autovacuum and autoanalyze thresholds.
 */
export const observationLatest = conditionsSchema.table(
  "observation_latest",
  // Fixed-width columns first, widest alignment first, then the
  // variable-length ones, the reading and template last: no row pays
  // alignment padding.
  {
    seriesId: bigint("series_id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    // The source versions the row was last changed at, as the record tables
    // keep them; null on a fused row, which no source publishes.
    publicationVersion: bigint("publication_version", { mode: "number" }),
    selectionVersion: bigint("selection_version", { mode: "number" }),
    deadlineVersion: bigint("deadline_version", { mode: "number" }),
    effectiveFrom: tstz("effective_from").notNull(),
    sinceAt: tstz("since_at").notNull(),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
    /** First speed reading after the site moved. Earlier hours belong to the old road. */
    locationChangedAt: tstz("location_changed_at"),
    effectiveUntil: tstz("effective_until"),
    losConfirmedAt: tstz("los_confirmed_at"),
    expiresAt: tstz("expires_at"),
    valueNum: doublePrecision("value_num"),
    confidenceScore: doublePrecision("confidence_score"),
    corroborations: integer("corroborations").notNull().default(0),
    retentionDays: smallint("retention_days"),
    fusedPublic: boolean("fused_public"),
    subjectKey: text("subject_key").notNull(),
    property: text("property").notNull(),
    qualifierKey: text("qualifier_key").notNull().default(""),
    sourceId: text("source_id").notNull(),
    subjectKind: text("subject_kind").notNull(),
    accessMode: text("access_mode").notNull(),
    resultType: text("result_type").notNull(),
    templateHash: text("template_hash").notNull(),
    featureId: text("feature_id"),
    componentKey: text("component_key"),
    situationId: text("situation_id"),
    /** A crowd row's record id (null on every other row, so no feed update changes an indexed value). */
    crowdRecordId: text("crowd_record_id"),
    contributorReceiptId: text("contributor_receipt_id"),
    valueMoney: numeric("value_money", { precision: 14, scale: 4 }),
    valueText: text("value_text"),
    unit: text("unit"),
    currency: text("currency"),
    fusedFrom: text("fused_from").array(),
    /** A fused row's contributing sources (their rows' `source_id`), in contributor order without repeats. */
    fusedSources: text("fused_sources").array(),
    /** The member whose feature supplied the fused geometry, even when it contributed no reading. */
    fusedLocationSource: text("fused_location_source"),
    evidenceState: text("evidence_state"),
    geom: geometry("geom"),
    reading: jsonb("reading").notNull(),
    template: jsonb("template").notNull(),
  },
  (t) => [
    // A series is its subject, property, qualifiers and source.
    unique("observation_latest_series_key").on(
      t.subjectKey,
      t.property,
      t.qualifierKey,
      t.sourceId,
    ),
    check(
      "observation_latest_access_mode_check",
      sql.raw(enumCheckSql("access_mode", ACCESS_MODES)),
    ),
    check(
      "observation_latest_evidence_state_check",
      sql.raw(`evidence_state IS NULL OR ${enumCheckSql("evidence_state", EVIDENCE_STATES)}`),
    ),
    check(
      "observation_latest_publication_check",
      sql.raw(
        `(source_id IN (${FUSED_SOURCE_IDS.map((id) => `'${id}'`).join(", ")}))
          = (num_nulls(publication_version, selection_version, deadline_version) = 3)
        AND num_nulls(publication_version, selection_version, deadline_version) IN (0, 3)`,
      ),
    ),
    index("observation_latest_geom_idx").using("gist", t.geom),
    // Leads with the property, so it serves a filter by property alone too.
    index("observation_latest_property_value_text_idx").on(t.property, t.valueText),
    // A poll compares its readings with every series of its source. A series'
    // id is also its position among them: taken at insertion and never
    // changed. Neither column changes on a reading's update, which stays
    // heap-only.
    index("observation_latest_receipt_hash_idx").on(sql`hashtext(${t.contributorReceiptId})`),
    index("observation_latest_source_id_series_id_idx").on(t.sourceId, t.seriesId),
    index("observation_latest_feature_id_component_key_idx").on(t.featureId, t.componentKey),
    index("observation_latest_value_money_fuel_price_idx")
      .on(t.valueMoney)
      .where(sql`${t.property} = 'fuel.price'`),
    index("observation_latest_expires_at_idx")
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} IS NOT NULL`),
    // Reads of readings since an instant (the last day's fire pixels). BRIN
    // summarizes block ranges, so a reading's update stays heap-only; a btree
    // on what every reading changes would not.
    index("observation_latest_effective_from_idx").using("brin", t.effectiveFrom),
    // A crowd report is found by its record id: votes, replays and re-keying
    // name it. Indexing an expression over `reading` would change with every
    // reading of every series and keep their updates from being HOT.
    index("observation_latest_crowd_record_id_idx")
      .on(t.crowdRecordId)
      .where(sql`${t.crowdRecordId} IS NOT NULL`),
  ],
);

/** Hourly aggregates of a series: count, extremes, mean and, where declared, a histogram. */
export const observationRollupHourly = conditionsSchema.table(
  "observation_rollup_hourly",
  {
    // Fixed-width columns first, as in observation_latest.
    seriesId: bigint("series_id", { mode: "number" }).notNull(),
    hourUtc: tstz("hour_utc").notNull(),
    min: doublePrecision("min").notNull(),
    max: doublePrecision("max").notNull(),
    mean: doublePrecision("mean").notNull(),
    sampleCount: integer("sample_count").notNull(),
    lineageComplete: boolean("lineage_complete").notNull().default(false),
    /** Distinct immutable receipt IDs of every sample in this bucket. */
    contributorReceiptIds: text("contributor_receipt_ids").array(),
    bins: smallint("bins").array(),
    counts: integer("counts").array(),
    /** Null when the samples do not all establish the same site location. */
    locationHash: text("location_hash"),
  },
  (t) => [
    ...receiptIndexes("observation_rollup_hourly", t.contributorReceiptIds),
    primaryKey({ name: "observation_rollup_hourly_pkey", columns: [t.seriesId, t.hourUtc] }),
    foreignKey({
      name: "observation_rollup_hourly_series_id_fkey",
      columns: [t.seriesId],
      foreignColumns: [observationLatest.seriesId],
    }).onDelete("cascade"),
    index("observation_rollup_hourly_hour_utc_idx").on(t.hourUtc),
  ],
);

/** Daily aggregates of slow series (fuel prices). */
export const observationRollupDaily = conditionsSchema.table(
  "observation_rollup_daily",
  {
    seriesId: bigint("series_id", { mode: "number" }).notNull(),
    dayUtc: date("day_utc").notNull(),
    sampleCount: integer("sample_count").notNull(),
    /** Distinct immutable receipt IDs of every sample in this bucket. */
    contributorReceiptIds: text("contributor_receipt_ids").array(),
    lineageComplete: boolean("lineage_complete").notNull().default(false),
    min: doublePrecision("min").notNull(),
    max: doublePrecision("max").notNull(),
    mean: doublePrecision("mean").notNull(),
  },
  (t) => [
    ...receiptIndexes("observation_rollup_daily", t.contributorReceiptIds),
    primaryKey({ name: "observation_rollup_daily_pkey", columns: [t.seriesId, t.dayUtc] }),
    foreignKey({
      name: "observation_rollup_daily_series_id_fkey",
      columns: [t.seriesId],
      foreignColumns: [observationLatest.seriesId],
    }).onDelete("cascade"),
    index("observation_rollup_daily_day_utc_idx").on(t.dayUtc),
  ],
);

/** One bounded maintenance scan per kind. Keep the end fixed until the scan wraps. */
export const observationCleanup = conditionsSchema.table("observation_cleanup", {
  kind: text("kind").primaryKey(),
  afterId: text("after_id"),
  throughId: text("through_id"),
});

/**
 * One bounded set of rolling flow counters per source, and short digests of what was new in
 * the polls held back lately, with no station IDs or readings.
 */
export const observationTurnover = conditionsSchema.table("observation_turnover", {
  sourceId: text("source_id").primaryKey(),
  state: jsonb("state").notNull(),
});

/**
 * Where each rollup period has been aggregated up to (exclusive); null before the
 * first time. While a closing is under way `closing_before` says up to where: no
 * poll keeps history from before it any more, and those that began earlier, which
 * hold the lock of the `epoch` before, are waited for. No poll waits for a closing.
 */
export const observationRollupProgress = conditionsSchema.table("observation_rollup_progress", {
  period: text("period").primaryKey(),
  finalizedBefore: tstz("finalized_before"),
  closingBefore: tstz("closing_before"),
  epoch: integer("epoch").notNull().default(0),
});

/**
 * Holds no row. What works stored readings or records into something it stores
 * later holds this table while it reads and writes, and what removes them for
 * good waits for it to let go: see `derivations.ts` of the storage package.
 */
export const derivationGate = conditionsSchema.table("derivation_gate", {
  id: smallint("id").primaryKey(),
});
