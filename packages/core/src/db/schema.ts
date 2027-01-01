import {
  CONFIGURED_INSTANCE_ID_PATTERN,
  enumCheckSql,
  MAX_INSTANCE_ID_LENGTH,
  TOMBSTONE_REASONS,
} from "@openconditions/model";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { WORK_ROLES } from "./authority-schema.js";
import {
  bytea,
  conditionsSchema,
  geometry,
  receiptIndexes,
  sealedSecretCheck,
  xid8,
} from "./columns.js";
import { feature, REVISIONED_CLASSES } from "./record-schema.js";

/** A segment's level of service, worst last but `unknown`. */
export const SEGMENT_LOS = [
  "free_flow",
  "heavy",
  "queuing",
  "stationary",
  "blocked",
  "unknown",
] as const;

/** How a segment speed was obtained: measured on the segment, or propagated from a neighbour. */
export const SEGMENT_SPEED_CONFIDENCES = ["measured", "estimated"] as const;

/**
 * One row per feed source, updated on every poll cycle (including a 304/
 * unchanged no-op) so freshness and orphan-status can be derived from *when
 * the source last polled/succeeded* rather than from any individual row's
 * `fetched_at`. This is what lets a healthy feed sitting behind a 304 keep
 * its last-good records indefinitely instead of being swept as orphaned
 * once its polls carry them no longer — a write leaves unchanged records untouched, so
 * a per-record freshness check would otherwise treat an unchanged-but-healthy
 * source as gone stale.
 *
 * The `accepted_*` columns are the last success as it was: which attempt won,
 * when it was committed, and the intervals and freshness window that attempt was
 * admitted with. They move together and only with a success, so neither a
 * failed attempt, another one of the same instant nor an edited schedule changes
 * how long what is stored counts as current; a source with one complete answer
 * has one row, and a partial answer renews nothing. A source is asked in parts,
 * and a poll that asked for its live states alone says nothing of its records:
 * `accepted_readings_at`, `accepted_offers_at` and `accepted_records_at` are when
 * every part that states readings, offers or anything else last answered.
 * Each keeps its original intervals. Null uses the accepted poll itself.
 * The Unix epoch with zero intervals marks a part no poll has yet confirmed.
 * A poll that heard nothing of what is current moves the other two alone, and
 * not the accepted poll. Endpoints of one part accepted at different polls are
 * kept in `accepted_inputs`, each with its own completion and timing: the part is as old
 * as the oldest of them, and its interval is the one that ends with the first
 * to end. `conditions.source_evidence` turns these into deadlines. `fresh_since`
 * marks a return after the readings' freshness window lapsed.
 *
 * `records_swept_at` and `offers_swept_at` say that the sweep ended what is stored
 * because no poll carried it any longer, which nobody has published since. An
 * unchanged answer then confirms nothing: what it speaks of has to be written again.
 */
export const sourceStatus = conditionsSchema.table(
  "source_status",
  {
    source: text("source").primaryKey(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastNetworkSuccessAt: timestamp("last_network_success_at", { withTimezone: true }),
    freshnessDeadline: timestamp("freshness_deadline", { withTimezone: true }),
    sourcePublishedAt: timestamp("source_published_at", { withTimezone: true }),
    lastPublicationAt: timestamp("last_publication_at", { withTimezone: true }),
    publicationRevision: bigint("publication_revision", { mode: "number" }).notNull().default(0),
    lastOutcome: text("last_outcome"),
    /** What a poll of the outcome `held` waits for. */
    heldReason: text("held_reason"),
    acceptedAttemptId: bigint("accepted_attempt_id", { mode: "number" }),
    acceptedFinishedAt: timestamp("accepted_finished_at", { withTimezone: true }),
    acceptedReadingsAt: timestamp("accepted_readings_at", { withTimezone: true }),
    acceptedOffersAt: timestamp("accepted_offers_at", { withTimezone: true }),
    acceptedRecordsAt: timestamp("accepted_records_at", { withTimezone: true }),
    acceptedReadingsCadenceSec: integer("accepted_readings_cadence_sec"),
    acceptedReadingsFreshnessWindowSec: integer("accepted_readings_freshness_window_sec"),
    acceptedOffersCadenceSec: integer("accepted_offers_cadence_sec"),
    acceptedRecordsCadenceSec: integer("accepted_records_cadence_sec"),
    acceptedCadenceSec: integer("accepted_cadence_sec"),
    acceptedSlowestCadenceSec: integer("accepted_slowest_cadence_sec"),
    acceptedFreshnessWindowSec: integer("accepted_freshness_window_sec"),
    acceptedInputs:
      jsonb("accepted_inputs").$type<
        Record<
          string,
          Record<string, { at: string; intervalSec: number; windowSec?: number | undefined }>
        >
      >(),
    recordsSweptAt: timestamp("records_swept_at", { withTimezone: true }),
    offersSweptAt: timestamp("offers_swept_at", { withTimezone: true }),
    freshSince: timestamp("fresh_since", { withTimezone: true }),
    lastRowCount: integer("last_row_count"),
    activeEventCount: integer("active_event_count"),
    lastInserted: integer("last_inserted"),
    lastUpdated: integer("last_updated"),
    lastDeleted: integer("last_deleted"),
    lastRejected: integer("last_rejected"),
    lastSkipped: jsonb("last_skipped").$type<Record<string, number>>(),
    /** An aggregator's sources left out for their licence, as the last poll that read the licences found them. */
    unlicensedSources: jsonb("unlicensed_sources").$type<{ source: string; license?: string }[]>(),
    lastDurationMs: integer("last_duration_ms"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastError: text("last_error"),
    lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
    /** When the raw archive, over its cap, last evicted payloads from this source's hot window. */
    rawHotEvictedAt: timestamp("raw_hot_evicted_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // A success is recorded whole: all of its facts or none.
    check(
      "source_status_accepted_check",
      sql`num_nulls(${t.acceptedFinishedAt}, ${t.acceptedCadenceSec}, ${t.acceptedSlowestCadenceSec}, ${t.acceptedFreshnessWindowSec}) IN (0, 4)`,
    ),
  ],
);

/**
 * How long what is stored of a polled source stands at most, by its last
 * accepted poll and the intervals that was admitted with: its readings for
 * half an hour or two intervals, its offers and everything else for an hour or
 * two, each by the slowest endpoint that states it. The one place it is worked out: the
 * readers and the sweep of this instance go by it, and peers are told it. Each
 * is dated by when every part of the source that states it last answered, so a
 * poll of the live states alone carries no catalogue. A crowd report has its
 * own deadline only. A register stands by its own acceptance, also while
 * nobody ever heard how things are: then the readings have lapsed already. Of a source
 * no poll of which was accepted for anything there is no row, and nothing of it
 * lapses for want of one.
 */
export const sourceEvidence = conditionsSchema
  .view("source_evidence", {
    source: text("source"),
    polledAt: timestamp("polled_at", { withTimezone: true }),
    pollStartedAt: timestamp("poll_started_at", { withTimezone: true }),
    cadenceSec: integer("cadence_sec"),
    readingsUntil: timestamp("readings_until", { withTimezone: true }),
    offersUntil: timestamp("offers_until", { withTimezone: true }),
    recordsUntil: timestamp("records_until", { withTimezone: true }),
  })
  .as(sql`
    SELECT s.source,
           COALESCE(s.accepted_finished_at,
             GREATEST(s.accepted_records_at, s.accepted_offers_at)) AS polled_at,
           (SELECT a.attempted_at FROM conditions.source_poll_attempt a
             WHERE a.id = s.accepted_attempt_id AND a.source = s.source) AS poll_started_at,
           s.accepted_cadence_sec AS cadence_sec,
           COALESCE(s.accepted_readings_at, s.accepted_finished_at, 'epoch')
             + make_interval(secs => GREATEST(1800,
                 2 * COALESCE(s.accepted_readings_cadence_sec, s.accepted_cadence_sec, 0))) AS readings_until,
           COALESCE(s.accepted_offers_at, s.accepted_finished_at, 'epoch')
             + make_interval(secs => GREATEST(3600,
                 2 * COALESCE(s.accepted_offers_cadence_sec, s.accepted_slowest_cadence_sec, 0))) AS offers_until,
           COALESCE(s.accepted_records_at, s.accepted_finished_at, 'epoch')
             + make_interval(secs => GREATEST(3600,
                 2 * COALESCE(s.accepted_records_cadence_sec, s.accepted_slowest_cadence_sec, 0))) AS records_until
      FROM conditions.source_status s
     WHERE num_nonnulls(s.accepted_finished_at, s.accepted_records_at, s.accepted_offers_at) > 0`);

/**
 * A shrink of a source that its complete polls state and that has not yet
 * taken effect: a poll stating far fewer of what the source had in effect
 * (`series`: fewer than half its polled change-only series; `records`: a
 * record count at or under the shrink tripwire) is more likely an empty or
 * cut-off answer than a real loss, so it ends nothing. The shrink takes
 * effect once consecutive complete polls have kept stating it for long
 * enough; a complete poll that does not shrink, or a publication, clears it.
 * Kept in the database, so a restart does not forget it, and written by the
 * one process that polls the source.
 */
export const sourceShrink = conditionsSchema.table(
  "source_shrink",
  {
    sourceId: text("source_id").notNull(),
    scope: text("scope").notNull(),
    /** The first poll of the run that stated the shrink. */
    since: timestamp("since", { withTimezone: true }).notNull(),
    /** Consecutive complete polls that stated it. */
    polls: integer("polls").notNull(),
    /** What the latest of them stated, of what was in effect. */
    stated: integer("stated").notNull(),
    held: integer("held").notNull(),
    /** Digest of the baseline and the proposed change this run is confirming. */
    evidence: text("evidence").notNull(),
  },
  (t) => [
    primaryKey({ name: "source_shrink_pkey", columns: [t.sourceId, t.scope] }),
    check("source_shrink_scope_check", sql`${t.scope} IN ('series','records')`),
  ],
);

/**
 * One admitted piece of work of a source, and the audit trail of those that
 * ended; a scheduled task prunes old rows, and source_status remains the current
 * authority used by routing. A row is opened under the authority its work was
 * admitted with (role, incarnation, approval epoch, generation and schedule)
 * and closes once: as what it came to while that authority still held, else as
 * `superseded`, having changed nothing.
 */
export const sourcePollAttempt = conditionsSchema.table(
  "source_poll_attempt",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    source: text("source").notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    /** Null while the poll is still running: its id is the fetch id its raw payloads are filed under. */
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** What the work is for: a scheduled `poll`, one `cell` of a read, a `baseline` or `auxiliary` job, or an `operator`'s command. */
    purpose: text("purpose").notNull().default("poll"),
    /** Digests used by jobs which can outlive a change of the installed release. */
    releaseDependencies: text("release_dependencies").array(),
    /** What no two pieces of work may do at once: `source`, or the one cell. */
    scope: text("scope").notNull().default("source"),
    role: text("role").notNull().default("primary"),
    /** 0 for work no lease covered, which nothing admits. */
    incarnation: bigint("incarnation", { mode: "number" }).notNull().default(0),
    /** Null for a job of the service's own, of no reviewed source. */
    approvalEpoch: integer("approval_epoch"),
    generation: integer("generation").notNull().default(0),
    /** The timing it was admitted with: its shortest and longest data interval and freshness window. */
    cadenceSec: integer("cadence_sec"),
    slowestCadenceSec: integer("slowest_cadence_sec"),
    freshnessWindowSec: integer("freshness_window_sec"),
    /** The build that did it, for diagnosis. */
    build: text("build"),
    outcome: text("outcome").notNull(),
    networkValidated: boolean("network_validated").notNull(),
    published: boolean("published").notNull().default(false),
    activeEventCount: integer("active_event_count"),
    inserted: integer("inserted"),
    updated: integer("updated"),
    deleted: integer("deleted"),
    rejected: integer("rejected"),
    durationMs: integer("duration_ms"),
    /** The requests it sent: pages, redirects, tokens and retries included. */
    requests: integer("requests"),
    /** The bytes their answers took on the wire where the publisher said, else once decoded. */
    receivedBytes: bigint("received_bytes", { mode: "number" }),
    /**
     * The write-ahead log written while its publication ran, which includes
     * whatever others wrote meanwhile: no less than its own.
     */
    walBytes: bigint("wal_bytes", { mode: "number" }),
    /** Ingest role counters and the share of the transfer made at slower endpoint cadences. */
    pollWork: jsonb("poll_work"),
    partitionsSucceeded: integer("partitions_succeeded"),
    partitionsFailed: integer("partitions_failed"),
    partitionsTotal: integer("partitions_total"),
    error: text("error"),
    /** sha256 of each decoded response this attempt received, in fetch order: the identity a raw-payload archive files each response under. */
    payloadHashes: text("payload_hashes").array(),
    /** Role order and input digest for a reproducible archived situation poll. */
    replay: jsonb("replay"),
  },
  (t) => [
    index("source_poll_attempt_source_attempted_at_idx").on(t.source, t.attemptedAt),
    index("source_poll_attempt_attempted_at_id_idx").on(t.attemptedAt, t.id),
    index("source_poll_attempt_running_idx")
      .on(t.source, t.scope)
      .where(sql`${t.outcome} = 'running'`),
    check(
      "source_poll_attempt_purpose_check",
      sql`${t.purpose} IN ('poll','cell','baseline','auxiliary','operator')`,
    ),
    check("source_poll_attempt_role_check", sql.raw(enumCheckSql("role", WORK_ROLES))),
  ],
);

/**
 * Derived / native / osm free-flow baselines of measurement sites, by the
 * subject key of the site's `traffic.speed` series (`feature:<featureId>`),
 * upserted. `dow_bucket`: 0 = weekday (Mon–Fri), 1 = weekend, -1 = per-site
 * overall. `tod_bucket`: 0–23 hour, -1 = overall. `method`: 'native' |
 * 'derived' | 'osm_maxspeed'.
 */
export const sensorBaseline = conditionsSchema.table(
  "sensor_baseline",
  {
    subjectKey: text("subject_key").notNull(),
    source: text("source").notNull(),
    dowBucket: smallint("dow_bucket").notNull(),
    todBucket: smallint("tod_bucket").notNull(),
    /** The site used for training or an OSM lookup, including its last move. */
    locationHash: text("location_hash"),
    locationChangedAt: timestamp("location_changed_at", { withTimezone: true }),
    /** When too few of the training samples remain in the window. */
    validUntil: timestamp("valid_until", { withTimezone: true }),
    freeFlowKph: doublePrecision("free_flow_kph").notNull(),
    method: text("method").notNull(),
    contributorReceiptIds: text("contributor_receipt_ids").array(),
    lineageComplete: boolean("lineage_complete").notNull().default(false),
    permissionLicenses: text("permission_licenses").array(),
    contributing: text("contributing").array(),
    sampleCount: integer("sample_count").notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    ...receiptIndexes("sensor_baseline", t.contributorReceiptIds),
    primaryKey({
      name: "sensor_baseline_pkey",
      columns: [t.subjectKey, t.dowBucket, t.todBucket, t.method],
    }),
    index("sensor_baseline_source_dow_bucket_tod_bucket_idx").on(
      t.source,
      t.dowBucket,
      t.todBucket,
    ),
  ],
);

/**
 * Imported OSM highway ways for the sensored regions (weekly refresh). Raw
 * geometry source for the directed segment spine below.
 */
export const osmRoad = conditionsSchema.table(
  "osm_road",
  {
    wayId: bigint("way_id", { mode: "number" }).primaryKey(),
    geom: geometry("geom").notNull(),
    highway: text("highway").notNull(),
    oneway: boolean("oneway").notNull().default(false),
    onewayReversed: boolean("oneway_reversed").notNull().default(false),
    ref: text("ref"),
    name: text("name"),
    maxspeedKph: doublePrecision("maxspeed_kph"),
    region: text("region").notNull(),
    importConfigHash: text("import_config_hash"),
    importProvenance: jsonb("import_provenance"),
    importedAt: timestamp("imported_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("osm_road_geom_idx").using("gist", t.geom),
    index("osm_road_highway_idx").on(t.highway),
    index("osm_road_ref_idx").on(t.ref),
  ],
);

/**
 * The directed traffic-segment spine (v1: one row per way per travel
 * direction). `segmentId` = "${wayId}:${dir}", dir in {"f","b"}.
 */
export const roadSegment = conditionsSchema.table(
  "road_segment",
  {
    segmentId: text("segment_id").primaryKey(),
    wayId: bigint("way_id", { mode: "number" }).notNull(),
    dir: text("dir").notNull(),
    geom: geometry("geom").notNull(),
    highway: text("highway").notNull(),
    ref: text("ref"),
    lengthM: doublePrecision("length_m").notNull(),
    minZoom: smallint("min_zoom").notNull(),
    freeFlowKph: doublePrecision("free_flow_kph"),
    openlr: text("openlr"),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("road_segment_geom_idx").using("gist", t.geom),
    index("road_segment_way_id_idx").on(t.wayId),
    index("road_segment_min_zoom_idx").on(t.minZoom),
  ],
);

/** Most recent rejected snap. Replaced with the bindings at each graph rebuild. */
export const sensorMatchFailure = conditionsSchema.table("sensor_match_failure", {
  subjectKey: text("subject_key").primaryKey(),
  locationHash: text("location_hash"),
  reason: text("reason").notNull(),
});

/** Operator counts from the last speed refresh, one snapshot per native feed. */
export const speedCoverage = conditionsSchema.table("speed_coverage", {
  source: text("source").primaryKey(),
  asOf: timestamp("as_of", { withTimezone: true }).notNull(),
  counts: jsonb("counts").notNull(),
});

/**
 * Where a travel-time route runs on the road graph, or why its time may not
 * become a routing speed. It holds for one definition of the route, one graph
 * and one version of the rules; a row of any other is matched anew.
 */
export const travelTimeBinding = conditionsSchema.table(
  "travel_time_binding",
  {
    featureId: text("feature_id").primaryKey(),
    definitionHash: text("definition_hash").notNull(),
    graphGeneration: text("graph_generation").notNull(),
    rulesVersion: integer("rules_version").notNull(),
    /**
     * What a reading has to be about to be one of this definition: the
     * publisher's revision, its length and the hash of its location. A
     * publisher can move a route or correct its length under one revision.
     */
    routeVersion: text("route_version"),
    lengthM: doublePrecision("length_m"),
    locationHash: text("location_hash").notNull(),
    reason: text("reason"),
    /** `{segment_id, from_fraction, to_fraction}` in travel order. No foreign key: a graph rebuild replaces every segment. */
    spans: jsonb("spans"),
    boundAt: timestamp("bound_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "travel_time_binding_feature_id_fkey",
      columns: [t.featureId],
      foreignColumns: [feature.id],
    }).onDelete("cascade"),
    check(
      "travel_time_binding_result_check",
      sql`(${t.reason} IS NULL) = (${t.spans} IS NOT NULL)`,
    ),
  ],
);

/**
 * Speeds derived from travel times for the routing feed, kept apart from
 * `segment_speed` so that no map, profile, average or neighbouring estimate
 * takes them for measurements. Empty unless the operator opts in.
 */
export const travelTimeSpeed = conditionsSchema.table(
  "travel_time_speed",
  {
    segmentId: text("segment_id").notNull(),
    fromFraction: doublePrecision("from_fraction").notNull(),
    toFraction: doublePrecision("to_fraction").notNull(),
    /** The travel-time series behind the speed. */
    seriesId: bigint("series_id", { mode: "bigint" }).notNull(),
    /** The definition of the route it was derived for: a row of an earlier one is not served. */
    definitionHash: text("definition_hash").notNull(),
    currentKph: doublePrecision("current_kph").notNull(),
    freeFlowKph: doublePrecision("free_flow_kph"),
    los: text("los").notNull(),
    contributing: text("contributing").array().notNull(),
    /** Exact captured permission IDs; null means missing evidence and is never public. */
    permissionLicenses: text("permission_licenses").array(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "travel_time_speed_extent_check",
      sql`0 <= ${t.fromFraction} AND ${t.fromFraction} < ${t.toFraction} AND ${t.toFraction} <= 1`,
    ),
    primaryKey({
      name: "travel_time_speed_pkey",
      columns: [t.segmentId, t.fromFraction, t.toFraction],
    }),
    check("travel_time_speed_los_check", sql.raw(enumCheckSql("los", SEGMENT_LOS))),
  ],
);

/** Operator counts of the last derivation of routing speeds, one snapshot per travel-time feed. */
export const travelTimeCoverage = conditionsSchema.table("travel_time_coverage", {
  source: text("source").primaryKey(),
  asOf: timestamp("as_of", { withTimezone: true }).notNull(),
  counts: jsonb("counts").notNull(),
});

/** One binding per directed segment covered by a flow site. */
export const sensorSegment = conditionsSchema.table(
  "sensor_segment",
  {
    subjectKey: text("subject_key").notNull(),
    segmentId: text("segment_id").notNull(),
    fromFraction: doublePrecision("from_fraction").notNull(),
    toFraction: doublePrecision("to_fraction").notNull(),
    locationHash: text("location_hash").notNull(),
    offsetM: doublePrecision("offset_m").notNull(),
    bearingDeg: doublePrecision("bearing_deg"),
    matchedAt: timestamp("matched_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "sensor_segment_extent_check",
      sql`0 <= ${t.fromFraction} AND ${t.fromFraction} <= ${t.toFraction} AND ${t.toFraction} <= 1`,
    ),
    primaryKey({ name: "sensor_segment_pkey", columns: [t.subjectKey, t.segmentId] }),
    index("sensor_segment_segment_id_idx").on(t.segmentId),
  ],
);

/** Singleton identity and provenance of the segment spine currently active. */
export const roadGraphState = conditionsSchema.table(
  "road_graph_state",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    /** Last generation whose entire weekly profile set committed successfully. */
    profileGeneration: text("profile_generation"),
    generation: text("generation").notNull(),
    status: text("status").notNull().default("ready"),
    regions: jsonb("regions").notNull(),
    highwayClasses: jsonb("highway_classes").notNull(),
    pbfProvenance: jsonb("pbf_provenance").notNull(),
    importedAt: timestamp("imported_at", { withTimezone: true }).notNull(),
    activatedAt: timestamp("activated_at", { withTimezone: true }).notNull(),
  },
  (t) => [check("road_graph_state_singleton_check", sql`${t.singleton} IS TRUE`)],
);

/** Current reviewed public licence policy, refreshed atomically with the source catalogue. */
export const publicLicensePolicy = conditionsSchema.table("public_license_policy", {
  license: text("license").primaryKey(),
});

/**
 * The multi-source/crowd/federation fusion seam: one row per (segment,
 * source, extent), each source free to report on its own tier and cadence. A
 * `sensor` source is the freshest flow reading bound via `sensor_segment`;
 * later a crowd aggregate, a federation peer, or an authoritative feed can
 * land its own row here with its own tier. The fusion step (09) reduces all
 * rows per covered interval, keeping point observations separate.
 */
export const segmentObservation = conditionsSchema.table(
  "segment_observation",
  {
    segmentId: text("segment_id").notNull(),
    fromFraction: doublePrecision("from_fraction").notNull(),
    toFraction: doublePrecision("to_fraction").notNull(),
    source: text("source").notNull(),
    sourceTier: text("source_tier").notNull(),
    /** One internal series number per station behind the measured speed. */
    speedSites: bigint("speed_sites", { mode: "bigint" }).array(),
    currentKph: doublePrecision("current_kph"),
    freeFlowKph: doublePrecision("free_flow_kph"),
    speedRatio: doublePrecision("speed_ratio"),
    los: text("los").notNull(),
    /** How far the source trusts its own reading, 0 to 1. */
    confidenceScore: doublePrecision("confidence_score").notNull(),
    sampleCount: integer("sample_count"),
    /** Selected native identities and captured display receipts; rights stay in contributing. */
    nativeFieldSources: jsonb("native_field_sources"),
    fieldSources: jsonb("field_sources"),
    fieldContributors: jsonb("field_contributors"),
    fieldLineageComplete: jsonb("field_lineage_complete"),
    /** Exact captured permission IDs; null means missing evidence and is never public. */
    permissionLicenses: text("permission_licenses").array(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "segment_observation_extent_check",
      sql`0 <= ${t.fromFraction} AND ${t.fromFraction} <= ${t.toFraction} AND ${t.toFraction} <= 1`,
    ),
    primaryKey({
      name: "segment_observation_pkey",
      columns: [t.segmentId, t.source, t.fromFraction, t.toFraction],
    }),
    check("segment_observation_los_check", sql.raw(enumCheckSql("los", SEGMENT_LOS))),
  ],
);

/**
 * Weekly per-(directed stretch, weekday, hour) typical-speed profiles, derived from
 * the hourly `traffic.speed` rollups and bucketed in the segment's REGION-LOCAL
 * time (Valhalla convention: `dow` 0=Sun…6=Sat, `tod_hour` 0-23). Exported
 * to bake Valhalla's predicted-traffic tiles (see plan 12).
 */
export const segmentProfile = conditionsSchema.table(
  "segment_profile",
  {
    segmentId: text("segment_id").notNull(),
    fromFraction: doublePrecision("from_fraction").notNull(),
    toFraction: doublePrecision("to_fraction").notNull(),
    dow: smallint("dow").notNull(),
    todHour: smallint("tod_hour").notNull(),
    speedKph: doublePrecision("speed_kph").notNull(),
    sampleCount: integer("sample_count").notNull(),
    contributorReceiptIds: text("contributor_receipt_ids").array(),
    lineageComplete: boolean("lineage_complete").notNull().default(false),
    permissionLicenses: text("permission_licenses").array(),
    /** The sources whose readings built this bucket's median. */
    contributing: text("contributing").array().notNull().default(sql`'{}'::text[]`),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    ...receiptIndexes("segment_profile", t.contributorReceiptIds),
    primaryKey({
      name: "segment_profile_pkey",
      columns: [t.segmentId, t.fromFraction, t.toFraction, t.dow, t.todHour],
    }),
    check(
      "segment_profile_extent_check",
      sql`0 <= ${t.fromFraction} AND ${t.fromFraction} < ${t.toFraction} AND ${t.toFraction} <= 1`,
    ),
  ],
);

/**
 * The fused + propagated live surface (one row per extent; the
 * render/routing read model). Populated by reducing `segment_observation`
 * rows per extent, then propagating whole-way measurements into adjacent gap segments
 * along the same ref/highway.
 */
export const segmentSpeed = conditionsSchema.table(
  "segment_speed",
  {
    segmentId: text("segment_id").notNull(),
    fromFraction: doublePrecision("from_fraction").notNull(),
    toFraction: doublePrecision("to_fraction").notNull(),
    /** One internal series number per station behind the measured speed. */
    speedSites: bigint("speed_sites", { mode: "bigint" }).array(),
    currentKph: doublePrecision("current_kph"),
    freeFlowKph: doublePrecision("free_flow_kph"),
    speedRatio: doublePrecision("speed_ratio"),
    los: text("los").notNull(),
    confidence: text("confidence").notNull(),
    sourceTier: text("source_tier"),
    contributing: text("contributing").array(),
    isEstimated: boolean("is_estimated").notNull().default(false),
    /** Selected native identities and captured display receipts; rights stay in contributing. */
    nativeFieldSources: jsonb("native_field_sources"),
    fieldSources: jsonb("field_sources"),
    fieldContributors: jsonb("field_contributors"),
    fieldLineageComplete: jsonb("field_lineage_complete"),
    /** Exact captured permission IDs; null means missing evidence and is never public. */
    permissionLicenses: text("permission_licenses").array(),
    observedAt: timestamp("observed_at", { withTimezone: true }),
    /** Earliest deadline of the inputs on this interval. No deadline means no publication. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "segment_speed_extent_check",
      sql`0 <= ${t.fromFraction} AND ${t.fromFraction} <= ${t.toFraction} AND ${t.toFraction} <= 1`,
    ),
    primaryKey({
      name: "segment_speed_pkey",
      columns: [t.segmentId, t.fromFraction, t.toFraction],
    }),
    check("segment_speed_los_check", sql.raw(enumCheckSql("los", SEGMENT_LOS))),
    check(
      "segment_speed_confidence_check",
      sql.raw(enumCheckSql("confidence", SEGMENT_SPEED_CONFIDENCES)),
    ),
  ],
);

/**
 * The last completed refresh of `segment_speed` and `travel_time_speed`,
 * written in the transaction that brought both to it. A refresh leaves the rows
 * that still hold untouched, so what it says of all of them is kept here: they
 * were as current as the readings of `published_at`.
 */
export const segmentSpeedPublication = conditionsSchema.table(
  "segment_speed_publication",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
    /** The road graph the speeds were derived on; null without one in use. */
    graphGeneration: text("graph_generation"),
    /** Whether `travel_time_speed` is of this refresh. If not, none of its rows may be served. */
    travelTimesReady: boolean("travel_times_ready").notNull(),
  },
  (t) => [check("segment_speed_publication_singleton_check", sql`${t.singleton} IS TRUE`)],
);

/**
 * One row per pseudonymous crowd reporter, keyed by the RFC 7638 thumbprint of
 * its P-256 public key. Carries the Beta reliability posterior
 * (`reputation_alpha`/`reputation_beta`) trained only by externally resolved
 * outcomes, participation counters, and the entitlement window that gates
 * whether the key may still submit. Enrollment refreshes `last_active_at` and
 * `entitlement_expires_at`; the records sweep deletes a reporter once both are
 * more than twelve months old, and the delete takes the reporter's votes,
 * refusals and token quotas with it and clears it from the evidence ledger.
 */
export const reporter = conditionsSchema.table(
  "reporter",
  {
    keyId: text("key_id").primaryKey(),
    pubJwk: jsonb("pub_jwk").notNull(),
    reputationAlpha: doublePrecision("reputation_alpha").notNull(),
    reputationBeta: doublePrecision("reputation_beta").notNull(),
    corroboratedCount: integer("corroborated_count").notNull().default(0),
    trustSignal: doublePrecision("trust_signal"),
    entitlementExpiresAt: timestamp("entitlement_expires_at", { withTimezone: true }).notNull(),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("reporter_last_active_at_idx").on(t.lastActiveAt),
    check("reporter_reputation_alpha_check", sql`${t.reputationAlpha} > 0`),
    check("reporter_reputation_beta_check", sql`${t.reputationBeta} > 0`),
    check("reporter_status_check", sql`${t.status} IN ('active','blocked')`),
  ],
);

/**
 * Per-(key, epoch) count of anti-abuse tokens already issued — the rate-limit
 * ledger for a reporter's submission entitlement. The records sweep deletes a
 * row once its epoch (a UTC day) has ended.
 */
export const tokenQuota = conditionsSchema.table(
  "token_quota",
  {
    keyId: text("key_id").notNull(),
    epoch: text("epoch").notNull(),
    issued: integer("issued").notNull().default(0),
  },
  (t) => [
    primaryKey({ name: "token_quota_pkey", columns: [t.keyId, t.epoch] }),
    foreignKey({
      name: "token_quota_key_id_fkey",
      columns: [t.keyId],
      foreignColumns: [reporter.keyId],
    }).onDelete("cascade"),
  ],
);

/**
 * Durable single-use ledger for redeemed anti-abuse tokens: one row per spent
 * token, keyed by the SHA-256 hex of the full serialized token bytes (each
 * token carries a random 32-byte nonce, so the hash is unique per token).
 * Redemption INSERTs here FIRST and treats a primary-key violation as
 * already-spent — fail closed. `purpose` records the domain-separated public
 * context the token was redeemed under. `expires_at` is the token's own
 * expiry, the end of its issuer key's validity: no token redeems after it, so
 * the records sweep deletes the row then.
 */
export const spentToken = conditionsSchema.table(
  "spent_token",
  {
    tokenHash: text("token_hash").primaryKey(),
    purpose: text("purpose").notNull(),
    spentAt: timestamp("spent_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("spent_token_expires_at_idx").on(t.expiresAt)],
);

/**
 * Operator-controlled block list: one row per reporter key an accountable
 * reviewer has blocked. Blocking is a post-hoc moderation action — it both
 * records the decision here (with the reviewer identity and reason for audit)
 * and flips the reporter row's status to `blocked`, so the attester zeroes the
 * key's grants and the report/vote paths refuse it. Block lists are NEVER
 * auto-synced across federation; each instance owns its own.
 */
export const blockList = conditionsSchema.table("block_list", {
  keyId: text("key_id").primaryKey(),
  reason: text("reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  createdBy: text("created_by").notNull(),
});

/**
 * The ordered events of the records this instance publishes, each written in
 * the transaction of its change, so a rollback appends nothing. Which classes
 * have events is the operator's choice (`event_publication`). A reading never
 * has one: only what a series says now is published, from its row.
 *
 * An event is placed by its source, the source's version its transaction took
 * (`source_publication`) and its ordinal in that transaction. That is the
 * order the changes of a source were committed in, and the one a peer reads
 * them in; events of two sources have no order. `(txid, seq)` is the position
 * the public outbox and the push, which go over every source at once, continue
 * from. The writer takes a nondecreasing transaction fence under the source
 * lock and inserts in ordinal order, so the two orders agree for each source.
 *
 * `snapshot` is the record as the public could see it at that change, never
 * rewritten: no reporter, no merged source whose terms are not public, extras
 * only of a source that federates them. `before` and `after` say who could
 * see the record around the change (`{ bbox, priority, evidence? }`, null when
 * nobody could), so a reader whose area it left can be told so without what
 * it became. A delete carries its reason and no record. An erasure removes every
 * event of the record, its end included, and leaves an `erase` entry that says
 * where the record stood (`position`) and nothing else: whoever has an entry of
 * it knows the place from there, and nobody else learns a name. What a peer
 * holds under a grant is erased through `federation_erasure` instead.
 */
export const federationOutbox = conditionsSchema.table(
  "federation_outbox",
  {
    seq: bigint("seq", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    sourceId: text("source_id").notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    ordinal: integer("ordinal").notNull(),
    /** Where the record stands among its source's rows of the class. */
    position: bigint("position", { mode: "number" }).notNull(),
    operation: text("operation").notNull(),
    recordClass: text("record_class").notNull(),
    recordId: text("record_id"),
    canonicalId: text("canonical_id"),
    kind: text("kind"),
    domain: text("domain"),
    revision: integer("revision"),
    snapshot: jsonb("snapshot"),
    tombstoneReason: text("tombstone_reason"),
    before: jsonb("before"),
    after: jsonb("after"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    txid: xid8("txid").notNull().default(sql`pg_current_xact_id()`),
  },
  (t) => [
    unique("federation_outbox_source_id_version_ordinal_key").on(t.sourceId, t.version, t.ordinal),
    index("federation_outbox_record_class_record_id_seq_idx").on(t.recordClass, t.recordId, t.seq),
    index("federation_outbox_class_frontier_idx")
      .on(t.sourceId, t.recordClass, t.version, t.ordinal)
      .where(sql`operation <> 'erase'`),
    // An operator may erase a parent long after its own row has been swept.
    index("federation_outbox_offer_subject_idx")
      .on(
        sql`(COALESCE(${t.snapshot} #>> '{subject,featureId}', ${t.snapshot} #>> '{subject,situationId}'))`,
      )
      .where(sql`record_class='offer'`),
    index("federation_outbox_inputs_idx")
      .using("gin", sql`(${t.snapshot} #> '{provenance,derivedFrom,records}') jsonb_path_ops`)
      .where(sql`snapshot #> '{provenance,derivedFrom,records}' IS NOT NULL`),
    index("federation_outbox_txid_seq_idx").on(t.txid, t.seq),
    // The daily retention prune deletes the oldest entries first.
    index("federation_outbox_created_at_idx").on(t.createdAt),
    check(
      "federation_outbox_operation_check",
      sql`${t.operation} IN ('create','update','delete','erase')`,
    ),
    check(
      "federation_outbox_record_class_check",
      sql.raw(enumCheckSql("record_class", REVISIONED_CLASSES)),
    ),
    // A change carries its record, a delete its reason, and an erasure nothing but the place.
    check(
      "federation_outbox_shape_check",
      sql.raw(
        `CASE operation
          WHEN 'erase' THEN num_nonnulls(record_id, canonical_id, kind, domain, revision, snapshot,
                                         tombstone_reason, before, after) = 0
          WHEN 'delete' THEN num_nulls(record_id, kind, domain, revision, tombstone_reason) = 0
                             AND snapshot IS NULL
          ELSE num_nulls(record_id, kind, domain, revision) = 0 AND tombstone_reason IS NULL
               AND snapshot IS NOT NULL AND jsonb_typeof(snapshot) = 'object' END`,
      ),
    ),
    // Who could see the record: nobody before a create, somebody after it, nobody after a delete.
    check(
      "federation_outbox_selection_check",
      sql.raw(
        `CASE operation
          WHEN 'create' THEN before IS NULL AND after IS NOT NULL
          WHEN 'update' THEN before IS NOT NULL AND after IS NOT NULL
          ELSE after IS NULL END`,
      ),
    ),
  ],
);

/**
 * Which history the journal's entries belong to: at most one row. `txid` is a
 * raw transaction id, so a cursor only means something within one database
 * history. `epoch` names the current one; the federation service starts a new
 * epoch at boot (emptying the journal and resetting the push cursors) when
 * the row is missing (the operator's request after rolling the database
 * back), when the database is another one than it was (a dump restored into
 * a new database, a database re-created from a template, a move to another
 * cluster), when transaction ids went back (a logical restore) or when the
 * Postgres timeline changed (point-in-time recovery, promotion). `seen_xid`
 * is the highest transaction id the service has seen the database at;
 * `timeline_id` the timeline it last ran on, `database_oid` the database's
 * OID and `system_identifier` the cluster's, each null while it could not be
 * read. Every page states the epoch, so a subscriber knows its cursor is void.
 */
export const federationJournal = conditionsSchema.table(
  "federation_journal",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    epoch: uuid("epoch").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    seenXid: xid8("seen_xid").notNull(),
    /** Last (transaction, entry) pruned from this journal epoch. */
    prunedXid: xid8("pruned_xid"),
    prunedSeq: bigint("pruned_seq", { mode: "number" }),
    timelineId: integer("timeline_id"),
    databaseOid: bigint("database_oid", { mode: "number" }),
    systemIdentifier: bigint("system_identifier", { mode: "bigint" }),
  },
  (t) => [check("federation_journal_singleton_check", sql`${t.singleton}`)],
);

/** Last whole-source journal offer per peer. Null sources means all public sources. */
export const federationJournalOffer = conditionsSchema.table("federation_journal_offer", {
  audience: text("audience").primaryKey(),
  sources: text("sources").array(),
  /** A nonidentifying reset at (reset_xid, 0), replayed until the reader passes it. */
  resetXid: xid8("reset_xid"),
});

/**
 * The erasure fact, keyed by `record_id_hash` and the instance that erased it.
 * This instance's own (`peer_instance_id` empty) is a standing decision of its
 * operator: nothing brings the record back, from wherever, until the operator
 * lifts it, so its `expires_at` is `infinity`. What may be stored, kept or
 * published is decided by these rows in one place (`Erasures`).
 * `statement_hash` tells a situation's same statement under another id, `namespace` is the
 * source (or, of a crowd report, the instance) the id is of, whose raw files are
 * then not kept. A peer's erasure (`peer_instance_id` that peer) refuses only that
 * peer's deliveries, so no peer can block another's records, whatever copy of its
 * history it came back from. Its `expires_at` moves on while it still keeps
 * something out, and the records sweep deletes the row once it passes. The ROW
 * is the deletion fact, never the erased content: only digests of it.
 */
export const federationTombstone = conditionsSchema.table(
  "federation_tombstone",
  {
    recordIdHash: text("record_id_hash").notNull(),
    peerInstanceId: text("peer_instance_id").notNull().default(""),
    namespace: text("namespace").notNull(),
    statementHash: text("statement_hash"),
    reason: text("reason").notNull(),
    tombstonedAt: timestamp("tombstoned_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: "federation_tombstone_pkey", columns: [t.recordIdHash, t.peerInstanceId] }),
    index("federation_tombstone_expires_at_idx").on(t.expiresAt),
    check("federation_tombstone_reason_check", sql.raw(enumCheckSql("reason", TOMBSTONE_REASONS))),
    check(
      "federation_tombstone_standing_check",
      sql`${t.peerInstanceId} <> '' OR ${t.expiresAt} = 'infinity'`,
    ),
  ],
);

/**
 * The signatures of peers' messages taken already, each until the last
 * instant it could still be accepted at. Kept in the database so that neither a
 * restart nor a second process takes one twice.
 */
export const federationNonce = conditionsSchema.table(
  "federation_nonce",
  {
    keyId: text("key_id").notNull(),
    nonce: text("nonce").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: "federation_nonce_pkey", columns: [t.keyId, t.nonce] }),
    index("federation_nonce_expires_at_idx").on(t.expiresAt),
  ],
);

/**
 * Withdrawals that apply to earlier archives, including restored copies.
 * Decisions serialize on the instance revision. An archive carries only the
 * last opaque marker visible to its build. A sequence value could recur in
 * a different history after a restore.
 */
export const archiveWithdrawal = conditionsSchema.table("archive_withdrawal", {
  generation: bigint("generation", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
  marker: uuid("marker").notNull().defaultRandom(),
  namespace: text("namespace").notNull(),
  /** A record digest, `source` for all its records, `derived` for derived records or `extras` for extra fields only. */
  target: text("target").notNull(),
});

/**
 * The archive files that were verified to be free of everything withdrawn, each
 * keyed by a digest of the file (its name, size and time) and of what had been
 * withdrawn by then, so a file is read again only once more is, or another took
 * its place. Noted last, once every name a file is served under was checked. Kept
 * in the database, not beside the files, because the archive directory is served
 * as it is.
 */
export const archiveErasure = conditionsSchema.table("archive_erasure", {
  key: text("key").primaryKey(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The latest nightly archive, one file per record class, as a peer fetches
 * it: the dated file's name under the archive's URL, its SHA-256 (hex) and
 * size, and when the night's build began. A peer catching up from beyond its
 * live window is served these in a signed page and checks each file it
 * fetches against them. Kept in the database, not beside the files, because
 * the archive directory is served as it is.
 */
export const archiveFile = conditionsSchema.table("archive_file", {
  recordClass: text("record_class").primaryKey(),
  fileName: text("file_name").notNull(),
  sha256: text("sha256").notNull(),
  bytes: bigint("bytes", { mode: "number" }).notNull(),
  builtAt: timestamp("built_at", { withTimezone: true }).notNull(),
});

/**
 * The cells of on-demand sources whose fetch ended: a `fresh` cell
 * is not fetched again before `expires_at`, a `failed` one not before
 * `retry_at`. A cell is the id of a fixed grid square of the source's cell
 * size, so reads of overlapping boxes share it. A cell that is being fetched is
 * claimed by its running attempt (`source_poll_attempt.scope`), and one that was
 * refused, for want of permission, quota or a reader, has no row.
 */
export const onDemandFetch = conditionsSchema.table(
  "on_demand_fetch",
  {
    sourceId: text("source_id").notNull(),
    cell: text("cell").notNull(),
    /** When the cell was last answered; null until its first answer. */
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    status: text("status").notNull(),
    /**
     * What the last answer was: `complete`, `empty` where the publisher has
     * nothing there, `capped` where it cut the list, `partial` where records of
     * it could not be used.
     */
    answer: text("answer"),
    /** The approval and the reading of the source that answer came under: it is reused under no other. */
    approvalEpoch: integer("approval_epoch"),
    generation: integer("generation"),
    retryAt: timestamp("retry_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: "on_demand_fetch_pkey", columns: [t.sourceId, t.cell] }),
    check("on_demand_fetch_status_check", sql`${t.status} IN ('fresh','failed')`),
    check(
      "on_demand_fetch_answer_check",
      sql`${t.answer} IN ('complete','empty','capped','partial') AND (${t.status} <> 'fresh' OR ${t.answer} IS NOT NULL)
        OR ${t.answer} IS NULL AND ${t.status} <> 'fresh'`,
    ),
  ],
);

/**
 * The request budget of each on-demand source, kept in the database so a
 * restart does not reset it: a per-minute token bucket (`tokens`, last
 * refilled at `refilled_at`) and the requests made on each of the last UTC days
 * (`days`, `{"2027-01-31": 12}`), by the database's clock. Each day keeps its own
 * count, so a clock that is set back finds what was spent on that day.
 */
export const onDemandQuota = conditionsSchema.table("on_demand_quota", {
  sourceId: text("source_id").primaryKey(),
  tokens: real("tokens").notNull(),
  refilledAt: timestamp("refilled_at", { withTimezone: true }).notNull(),
  days: jsonb("days").notNull().default({}),
});

/**
 * One row: a fixed text sealed with the instance's secrets key, which the
 * ingest service writes once. Every other service that holds the key opens
 * it at start and refuses to start when it does not open, so a service given
 * another key than the ingest service's never seals anything with it.
 */
export const secretsKeyCheck = conditionsSchema.table(
  "secrets_key_check",
  {
    id: smallint("id").primaryKey().default(1),
    valueCiphertext: bytea("value_ciphertext").notNull(),
    valueIv: bytea("value_iv").notNull(),
    valueTag: bytea("value_tag").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("secrets_key_check_id_check", sql`${t.id} = 1`),
    check("secrets_key_check_value_check", sealedSecretCheck("value")),
  ],
);

/**
 * One row: the instance id, which the first ingest process to start writes
 * once. Every record id this instance originates, and every crowd signature
 * over one, carries it, so every service refuses to start with another id.
 * `database_oid` and `system_identifier` name the database it was written in, as
 * a trigger fills them in: in another one it came from a backup, and
 * `conditions.instance_is_held()` says so until its operator has it go on.
 */
export const instanceIdentity = conditionsSchema.table(
  "instance_identity",
  {
    id: smallint("id").primaryKey().default(1),
    instanceId: text("instance_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    databaseOid: bigint("database_oid", { mode: "number" }),
    systemIdentifier: bigint("system_identifier", { mode: "bigint" }),
  },
  (t) => [
    check("instance_identity_id_check", sql`${t.id} = 1`),
    check(
      "instance_identity_instance_id_check",
      sql.raw(
        `length("instance_id") <= ${MAX_INSTANCE_ID_LENGTH} AND "instance_id" ~ '${CONFIGURED_INSTANCE_ID_PATTERN.source}'`,
      ),
    ),
  ],
);

/**
 * This instance's rotating token-issuer keypairs, each valid across a
 * [not_before, not_after) window. The private key (PKCS#8) is stored sealed
 * with the instance's secrets key (AES-256-GCM, bound to the key id).
 */
export const issuerKey = conditionsSchema.table(
  "issuer_key",
  {
    keyId: text("key_id").primaryKey(),
    publicKey: bytea("public_key").notNull(),
    privateKeyCiphertext: bytea("private_key_ciphertext").notNull(),
    privateKeyIv: bytea("private_key_iv").notNull(),
    privateKeyTag: bytea("private_key_tag").notNull(),
    notBefore: timestamp("not_before", { withTimezone: true }).notNull(),
    notAfter: timestamp("not_after", { withTimezone: true }).notNull(),
  },
  () => [check("issuer_key_private_key_check", sealedSecretCheck("private_key"))],
);

/**
 * This instance's rotating federation Ed25519 signing keys. `key_id` and
 * `multibase` are both the key's publicKeyMultibase ("z6Mk…" — served in the
 * Actor document and exchanged out-of-band as the bilateral pin fingerprint);
 * `public_key` is the raw 32-byte Ed25519 key and `private_key` its PKCS#8
 * form — an operator secret that is never served, logged, or federated, and
 * stored sealed with the instance's secrets key (AES-256-GCM, bound to the
 * key id).
 * Rotation keeps the old and new key's [not_before, not_after) windows
 * overlapping (≥30 days) so peers keep verifying while the new key propagates.
 * Every key but the first is endorsed by the key before it: `endorsed_by` is
 * that key's id, and `endorsement` its and `endorsement_proof` the new key's
 * Ed25519 signature that the new key is this instance's next, which a peer
 * that trusts the old key checks before it trusts the new.
 */
export const federationInstanceKey = conditionsSchema.table(
  "federation_instance_key",
  {
    keyId: text("key_id").primaryKey(),
    publicKey: bytea("public_key").notNull(),
    privateKeyCiphertext: bytea("private_key_ciphertext").notNull(),
    privateKeyIv: bytea("private_key_iv").notNull(),
    privateKeyTag: bytea("private_key_tag").notNull(),
    multibase: text("multibase").notNull(),
    notBefore: timestamp("not_before", { withTimezone: true }).notNull(),
    notAfter: timestamp("not_after", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    endorsedBy: text("endorsed_by"),
    endorsement: bytea("endorsement"),
    endorsementProof: bytea("endorsement_proof"),
  },
  () => [check("federation_instance_key_private_key_check", sealedSecretCheck("private_key"))],
);

/**
 * The keys of a pinned peer this instance trusts beyond its configured pins:
 * the keys its actor document served, endorsed by a key already trusted,
 * when this instance last verified that document. Replaced at each
 * verification, so a key the peer retired is trusted no longer. `anchor` is
 * the configured pin the key's endorsements lead back to: a key is trusted
 * only while that pin is configured.
 */
export const federationPeerKey = conditionsSchema.table(
  "federation_peer_key",
  {
    peerInstanceId: text("peer_instance_id").notNull(),
    keyId: text("key_id").notNull(),
    anchor: text("anchor").notNull(),
    learnedAt: timestamp("learned_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ name: "federation_peer_key_pkey", columns: [t.peerInstanceId, t.keyId] })],
);

/**
 * Per-peer OPERATIONS (health) counters — a TRANSPORT-plane signal only. It
 * tracks how well a pinned peer behaves as a federation participant
 * (availability, and the rate of signature/replay/schema/rate-limit failures)
 * so an operator, the rate policy, or a reviewer notification can react.
 *
 * BINDING (ADR §8): PEER HEALTH IS SEPARATE FROM EVENT TRUTH. Nothing here ever
 * feeds evidence_state, confidence_score, routing eligibility, or reporter
 * reputation. A low-scoring peer's already-received events are never re-judged;
 * only transport controls (rate, block) may apply. `effective_tier_until` is a
 * transport-only cooldown marker for a temporary rate-tier downgrade — it does
 * not change how the peer's events are trusted.
 */
export const federationPeerHealth = conditionsSchema.table("federation_peer_health", {
  peerId: text("peer_id").primaryKey(),
  availabilityOk: integer("availability_ok").notNull().default(0),
  availabilityFail: integer("availability_fail").notNull().default(0),
  signatureFailures: integer("signature_failures").notNull().default(0),
  replayFailures: integer("replay_failures").notNull().default(0),
  schemaFailures: integer("schema_failures").notNull().default(0),
  rateViolations: integer("rate_violations").notNull().default(0),
  effectiveTierUntil: timestamp("effective_tier_until", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The schema versions a pinned peer advertises (`<key>@<major>.<minor>`, as
 * its actor document lists them), refreshed whenever this instance fetches
 * and verifies that document. Admitting the peer's records reads them: a
 * record of a schema the two do not share at one major is skipped.
 */
export const federationPeerCapabilities = conditionsSchema.table("federation_peer_capabilities", {
  peerInstanceId: text("peer_instance_id").primaryKey(),
  schemaVersions: text("schema_versions").array().notNull(),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
  /**
   * The protocol version the two negotiated from that document, which says
   * which routes the peer serves; null when not recorded.
   */
  protocolVersion: text("protocol_version"),
});

/**
 * Operator-controlled federation block list: one row per peer this operator has
 * blocked. Every request of a blocked peer is refused with 403. Blocking is a PER-OPERATOR transport decision — it is NEVER
 * auto-synced or propagated across the federation (a Tier-2 RECOMMENDED list an
 * operator may voluntarily adopt is a separate opt-in, not enforced here). Like
 * the reporter block list, blocking a peer is a transport control, never a
 * judgement that the peer's already-received events are false.
 */
export const federationBlocklist = conditionsSchema.table("federation_blocklist", {
  peerId: text("peer_id").primaryKey(),
  reason: text("reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdBy: text("created_by").notNull(),
});

/**
 * A peer's federation subscription: the relationship a subscribing instance
 * establishes so it receives this instance's outbox, plus HOW it wants that
 * delivery. `delivery_mode` layers push (webhook/sse) as a LATENCY optimization
 * over the proven pull contract. `cursor` is the PUSH-CHANNEL cursor: under
 * `priority_only` the push channel carries ONLY the priority classes and this
 * cursor advances ONLY over those priority events (the scan is priority-restricted
 * at SQL), so it can never be advanced past a non-priority but matching event.
 * COMPLETENESS is the peer's OWN read of each source under its grants; push is
 * a latency optimization for priority events, not the completeness channel. A successful push advances `cursor` to the
 * delivered priority page's frontier; a dropped push does NOT advance it, so the
 * same priority events re-push idempotently and the peer's pull covers everything.
 *
 * `push_failures` counts CONSECUTIVE delivery failures; once it reaches the
 * threshold the row flips to `push_disabled` and the publisher stops pushing —
 * the peer keeps every event via pull. A recovered peer re-enables push with a
 * PATCH (which resets the counter and status).
 *
 * `expires_at` is the subscription's lease: every accepted PATCH renews it,
 * and a subscription not renewed in time stops acting, is no longer shown to
 * its peer and is deleted, so a peer that disappeared is not pushed to for
 * good.
 */
export const federationSubscription = conditionsSchema.table(
  "federation_subscription",
  {
    id: text("id").primaryKey(),
    peerId: text("peer_id").notNull(),
    filter: jsonb("filter").notNull().default({}),
    deliveryMode: text("delivery_mode").notNull().default("pull"),
    inboxUrl: text("inbox_url"),
    cursor: text("cursor").notNull().default("0.0"),
    priorityOnly: boolean("priority_only").notNull().default(true),
    pushFailures: integer("push_failures").notNull().default(0),
    revision: integer("revision").notNull().default(0),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '30 days'`),
  },
  (t) => [
    index("federation_subscription_peer_id_idx").on(t.peerId),
    // A peer holds one pull subscription and one webhook per inbox, which it
    // patches to what it wants; a second would push or journal twice.
    uniqueIndex("federation_subscription_target_key")
      .on(t.peerId, t.deliveryMode, sql`coalesce(${t.inboxUrl}, '')`)
      .where(sql`${t.deliveryMode} <> 'sse'`),
    check(
      "federation_subscription_delivery_mode_check",
      sql`${t.deliveryMode} IN ('pull','webhook','sse')`,
    ),
    check("federation_subscription_status_check", sql`${t.status} IN ('active','push_disabled')`),
  ],
);

/** Durable latest provider revision, including explicit suppression with no public reading. */
export const observationRevision = conditionsSchema.table(
  "observation_revision",
  {
    sourceId: text("source_id").notNull(),
    featureId: text("feature_id").notNull(),
    property: text("property").notNull(),
    measuredAt: timestamp("measured_at", { withTimezone: true }).notNull(),
    rank: text("rank").notNull(),
    signature: text("signature").notNull(),
    suppressed: boolean("suppressed").notNull(),
  },
  (t) => [
    primaryKey({
      name: "observation_revision_pkey",
      columns: [t.sourceId, t.featureId, t.property],
    }),
  ],
);

/**
 * What the reader of a source remembers between polls: one current state per
 * source and scope, replaced only by the publication it belongs to and never by
 * an older one. The bytes are the reader's own, in the representation its slot
 * and version name. Only a reader of that representation can continue it.
 */
export const importerCheckpoint = conditionsSchema.table(
  "importer_checkpoint",
  {
    sourceId: text("source_id").notNull(),
    scope: text("scope").notNull(),
    slot: text("slot").notNull(),
    version: integer("version").notNull(),
    /** Counts the publications that replaced it; a proposal names the one it was made from. */
    revision: bigint("revision", { mode: "number" }).notNull(),
    /** When the poll it is of began. */
    asOf: timestamp("as_of", { withTimezone: true }).notNull(),
    /** What the service itself established of the source's coverage by then. */
    coverage: jsonb("coverage").notNull(),
    /** The digest of the reader that wrote it. */
    importer: text("importer").notNull(),
    data: bytea("data").notNull(),
    /** The member of its JSON that holds documents, emptied once the source may keep none. */
    documents: text("documents"),
  },
  (t) => [
    primaryKey({ name: "importer_checkpoint_pkey", columns: [t.sourceId, t.scope] }),
    check("importer_checkpoint_positive_check", sql`${t.version} > 0 AND ${t.revision} > 0`),
  ],
);

/** The messages of a rolling bulletin that still count, committed with the publication made from them. */
export const bulletinMessage = conditionsSchema.table(
  "bulletin_message",
  {
    sourceId: text("source_id").notNull(),
    identifier: text("identifier").notNull(),
    variant: text("variant").generatedAlwaysAs(sql`encode(sha256(body), 'hex')`).notNull(),
    retrieval: jsonb("retrieval").notNull(),
    body: bytea("body").notNull(),
    retainUntil: timestamp("retain_until", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ name: "bulletin_message_pkey", columns: [t.sourceId, t.variant] })],
);

/** What was last decided on a bulletin's messages, committed with them and the public records. */
export const bulletinDecision = conditionsSchema.table("bulletin_decision", {
  sourceId: text("source_id").primaryKey(),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull(),
  decision: jsonb("decision").notNull(),
});

/**
 * A publisher's own clocks as last accepted. They survive the expiry of their
 * records and are never pruned: an item forgotten could come back in an older
 * state. The empty item id holds the clock of the whole answer, which says
 * nothing of what an answer leaves out.
 */
export const reportClock = conditionsSchema.table(
  "report_clock",
  {
    sourceId: text("source_id").notNull(),
    itemId: text("item_id").notNull(),
    sent: text("sent").notNull(),
    published: text("published").notNull(),
    content: text("content").notNull(),
    expiry: text("expiry").notNull(),
  },
  (t) => [primaryKey({ name: "report_clock_pkey", columns: [t.sourceId, t.itemId] })],
);
