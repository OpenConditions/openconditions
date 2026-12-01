import { createHash } from "node:crypto";
import {
  advanceAnomalyState,
  CONTRIBUTOR_RECEIPT_VERSION,
  type CongestionTrend,
  type CorridorAdjacencyEdge,
  type CorridorSegmentNode,
  type IrregularityCause,
  type IrregularityLevel,
  MAX_CORRIDOR_BRIDGE_METERS,
  type PersistedAnomalyState,
  type SpeedSample,
  type StitchedCorridor,
  stitchAnomalousCorridors,
  timeZoneAt,
} from "@openconditions/core";
import { type Effect, effectStateAt, routingBlockers, type Validity } from "@openconditions/model";
import { RESOLVER_VERSION } from "@openconditions/roads";
import { rollupRetentionDaysFromEnv } from "@openconditions/storage";
import type postgres from "postgres";

interface GeoLineString {
  type: "LineString";
  coordinates: number[][];
}

import {
  type HolidayOverrides,
  holidayCalendarFingerprint,
  isFractionalHourTimezone,
  isPublicHoliday,
  localTimeInTimezone,
  nextLocalHourValidUntil,
  parseHolidayOverrides,
  resolveHolidayJurisdiction,
} from "./holidays/index.js";
import { TYPICAL_MIN_WINDOW_DAYS } from "./sensor-typical-baseline.js";

type Sql = postgres.Sql;
type Scope = "public" | "operator";

/** Maximum freshness of a measured speed reading (`segment-speed.ts` uses 15 min). */
const SPEED_FRESHNESS_MS = 15 * 60_000;

/** Off-carriageway closure scopes that leave cars unaffected (mirrors packages/publishers/src/valhalla.ts). */
const OFF_CARRIAGEWAY_SCOPES = new Set(["sidewalk", "cycleway", "rest_area", "facility"]);
const CAR_CLASSES = new Set(["car", "motor_vehicle"]);

/** Mirrors `packages/publishers/src/valhalla.ts` (`sparesCars`). */
function sparesCars(selector: Record<string, unknown>): boolean {
  if (typeof selector["class"] === "string") return CAR_CLASSES.has(selector["class"]);
  return Object.keys(selector).some((key) => key !== "usage" && key !== "raw");
}

/** Mirrors `packages/publishers/src/valhalla.ts` (`appliesToCars`). */
function appliesToCars(a: Effect["applicability"]): boolean {
  if (!a) return true;
  const plainCar = (selector: Record<string, unknown>) =>
    typeof selector["class"] === "string" &&
    CAR_CLASSES.has(selector["class"]) &&
    Object.keys(selector).every((key) => key === "class" || key === "raw");
  if (a.except?.some((s) => sparesCars(s as Record<string, unknown>))) return false;
  if (a.kind === "all") return true;
  return (
    a.kind === "classes" && (a.include ?? []).some((s) => plainCar(s as Record<string, unknown>))
  );
}

function closesRoad(effect: Effect): boolean {
  if (effect.kind === "closure") {
    return !OFF_CARRIAGEWAY_SCOPES.has(effect.scope);
  }
  return effect.kind === "lane_restriction" && effect.vehicleImpact === "all_lanes_closed";
}

interface MeasuredSegmentRow {
  segment_id: string;
  highway: string;
  ref: string | null;
  ref_tokens: string[] | null;
  length_m: number;
  road_region: string | null;
  lat: number;
  lng: number;
  current_kph: number;
  free_flow_kph: number | null;
  contributing: string[] | null;
  permission_licenses: string[] | null;
  field_sources: Record<string, string[]> | null;
  field_contributors: Record<string, unknown[]> | null;
  field_lineage_complete: Record<string, boolean> | null;
  speed_observed_at: string | Date;
  speed_cohort_key: string | null;
  speed_reading_digest: string | null;
  speed_site_keys: string[] | null;
  speed_lineage_complete: boolean | null;
  speed_permission_licenses: string[] | null;
  primary_source: string | null;
  source_country: string | null;
  source_subdivision: string | null;
}

interface TypicalBaselineRow {
  subject_key: string;
  dow: number;
  tod_hour: number;
  speed_p50_kph: number;
  speed_p25_kph: number;
  contributing: string[];
  lineage_complete: boolean;
  permission_licenses: string[] | null;
  receipt_credits: unknown[] | null;
  is_public: boolean;
}

interface StateRow {
  segment_id: string;
  cohort_key: string;
  samples: SpeedSample[];
  state: "normal" | "pending" | "active";
  pending_count: number;
  first_qualifying_at: string | Date | null;
  irregularity_since: string | Date | null;
  last_trend: CongestionTrend | null;
  last_speed_at: string | Date;
}

interface ClosureCandidateRow {
  segment_id: string;
  situation_id: string;
  effect_id: string;
  source_id: string;
  source_restricted: boolean;
  source_public_license: boolean;
  source_name: string | null;
  source_url: string | null;
  source_attribution: string | null;
  captured_license: string | null;
  captured_credits: unknown[] | null;
  kind: string;
  validity: Validity;
  effect: Effect;
  expires_at: string | Date | null;
  upstream_licenses: string[] | null;
}

interface ClosureWitness {
  situationId: string;
  effectId: string;
  sourceId: string;
  kind: string;
  validUntil: string | null;
  licenses: string[] | null;
  credits: unknown[];
}

interface SegmentAnomalyWrite {
  segmentId: string;
  typicalKph: number | null;
  typicalP25Kph: number | null;
  typicalRatio: number | null;
  projectedDelaySec: number | null;
  delayRateSecPerKm: number | null;
  holidayAdjusted: boolean;
  congestionTrend: CongestionTrend | null;
  irregularityLevel: IrregularityLevel | null;
  irregularityCause: IrregularityCause | null;
  irregularitySince: string | null;
  corridorId: string | null;
  closureWitness: ClosureWitness | null;
  evaluatedSpeedDigest: string | null;
  evaluatedSpeedAt: string;
  causeValidUntil: string | null;
  validUntil: string;
  typicalContributing: string[] | null;
  typicalLineageComplete: boolean;
  typicalPermissionLicenses: string[] | null;
  trendContributing: string[] | null;
  trendLineageComplete: boolean;
  trendPermissionLicenses: string[] | null;
  causeContributing: string[] | null;
  causeLineageComplete: boolean;
  causePermissionLicenses: string[] | null;
  fieldSources: Record<string, string[]>;
  fieldContributors: Record<string, unknown[]>;
  fieldLineageComplete: Record<string, boolean>;
}

function toIso(v: string | Date | null | undefined): string | null {
  if (v == null) return null;
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function unionSortedStrings(arrays: ReadonlyArray<readonly string[] | null | undefined>): string[] {
  const set = new Set<string>();
  for (const arr of arrays) {
    if (!arr) continue;
    for (const item of arr) {
      if (item) set.add(item);
    }
  }
  return [...set].sort();
}

function unionPermissionLicenses(
  arrays: ReadonlyArray<readonly string[] | null | undefined>,
): string[] | null {
  const set = new Set<string>();
  for (const arr of arrays) {
    if (!arr || arr.length === 0) return null;
    for (const item of arr) {
      if (!item) return null;
      set.add(item);
    }
  }
  return set.size > 0 ? [...set].sort() : null;
}

function unionCredits(arrays: ReadonlyArray<readonly unknown[] | null | undefined>): unknown[] {
  const byKey = new Map<string, unknown>();
  for (const arr of arrays) {
    if (!arr) continue;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const key = JSON.stringify(item);
      if (!byKey.has(key)) byKey.set(key, item);
    }
  }
  return [...byKey.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
}

function extractSourceIdsFromCredits(credits: readonly unknown[]): string[] {
  const ids = new Set<string>();
  for (const c of credits) {
    if (
      c &&
      typeof c === "object" &&
      typeof (c as Record<string, unknown>)["sourceId"] === "string"
    ) {
      ids.add((c as Record<string, unknown>)["sourceId"] as string);
    }
  }
  return [...ids].sort();
}

export interface RefreshSegmentAnomaliesOpts {
  /** Optional holiday overrides (defaults to `process.env.OPENCONDITIONS_HOLIDAY_OVERRIDES`). */
  holidayOverrides?: HolidayOverrides;
  /** Optional statement timeout inside each scope's transaction (ms, default 30_000). */
  statementTimeoutMs?: number;
  /** Optional hourly rollup retention override (defaults to `rollupRetentionDaysFromEnv().hourly`). */
  windowDays?: number;
  /** Minimum hourly rollup retention required for typical baselines (default 21). */
  minWindowDays?: number;
  /** Optional binding resolver version override (defaults to `RESOLVER_VERSION`). */
  resolverVersion?: string;
  /** Optional warning sink. */
  onWarning?: (message: string) => void;
}

export interface ScopeAnomalySummary {
  evaluated: number;
  anomaliesWritten: number;
  activeIrregularities: number;
  corridorsWritten: number;
  statesUpdated: number;
}

export interface RefreshSegmentAnomaliesResult {
  ok: boolean;
  asOf: string;
  public: ScopeAnomalySummary;
  operator: ScopeAnomalySummary;
}

const EMPTY_SUMMARY: ScopeAnomalySummary = {
  evaluated: 0,
  anomaliesWritten: 0,
  activeIrregularities: 0,
  corridorsWritten: 0,
  statesUpdated: 0,
};

interface ScopeRefreshConfig {
  overrides: HolidayOverrides;
  fingerprint: string;
  typicalEligible: boolean;
  resolverVersion: string;
  statementTimeoutMs: number;
}

function evidenceDigest(
  contributing: readonly string[],
  licenses: readonly string[] | null,
): string {
  return createHash("sha256")
    .update(JSON.stringify({ c: contributing, l: licenses ?? null }))
    .digest("hex")
    .slice(0, 16);
}

async function refreshScopeAnomalies(
  sql: Sql,
  scope: Scope,
  asOfIso: string,
  cfg: ScopeRefreshConfig,
): Promise<ScopeAnomalySummary> {
  const { overrides, fingerprint, typicalEligible, resolverVersion, statementTimeoutMs } = cfg;
  const asOfDate = new Date(asOfIso);
  const asOfMs = asOfDate.getTime();
  const speedTable =
    scope === "public" ? sql`conditions.segment_speed_public` : sql`conditions.segment_speed`;

  // 1. Read measured oneway segments for this scope.
  // Two-way ways (rs.oneway = false) have arbitrary :f/:b sensor-snap tie-breaks
  // and are excluded from directed anomalies, closure attribution, and corridors.
  const measuredRows = await sql<MeasuredSegmentRow[]>`
    SELECT
      rs.segment_id,
      rs.highway,
      rs.ref,
      rs.ref_tokens,
      rs.length_m,
      r.region AS road_region,
      ST_Y(pt.g) AS lat,
      ST_X(pt.g) AS lng,
      sp.current_kph,
      sp.free_flow_kph,
      sp.contributing,
      sp.permission_licenses,
      sp.field_sources,
      sp.field_contributors,
      sp.field_lineage_complete,
      sp.speed_observed_at,
      sp.speed_cohort_key,
      sp.speed_reading_digest,
      sp.speed_site_keys,
      sp.speed_lineage_complete,
      sp.speed_permission_licenses,
      COALESCE(sp.native_field_sources -> 'speed' ->> 0, sp.contributing[1]) AS primary_source,
      src.country AS source_country,
      src.subdivision AS source_subdivision
    FROM ${speedTable} sp
    JOIN conditions.road_segment rs ON rs.segment_id = sp.segment_id
    CROSS JOIN LATERAL (SELECT ST_PointOnSurface(rs.geom) AS g) pt
    LEFT JOIN conditions.osm_road r ON r.way_id = rs.way_id
    LEFT JOIN conditions.source src
      ON src.id = COALESCE(sp.native_field_sources -> 'speed' ->> 0, sp.contributing[1])
    WHERE sp.is_estimated = false
      AND sp.current_kph IS NOT NULL
      AND sp.speed_observed_at IS NOT NULL
      AND rs.oneway IS TRUE`;

  if (measuredRows.length === 0) {
    // Still clear expired anomaly/corridor rows for this scope cleanly.
    await sql.begin(async (tx) => {
      if (statementTimeoutMs > 0) {
        await tx.unsafe(`SET LOCAL statement_timeout = '${Math.trunc(statementTimeoutMs)}ms'`);
      }
      await tx`DELETE FROM conditions.segment_anomaly WHERE scope = ${scope}`;
      await tx`DELETE FROM conditions.segment_corridor_anomaly WHERE scope = ${scope}`;
      await tx`
        DELETE FROM conditions.segment_anomaly_state
        WHERE scope = ${scope} AND updated_at < ${asOfIso}::timestamptz - interval '2 hours'`;
    });
    return EMPTY_SUMMARY;
  }

  // 2. Resolve per-segment local (dow, hour), holiday status, and cohort site keys.
  interface SegContext {
    row: MeasuredSegmentRow;
    tz: string | null;
    lookupDow: number | null;
    lookupHour: number | null;
    holidayAdjusted: boolean;
    speedObservedIso: string;
    validUntilIso: string;
    siteKeys: string[];
  }

  const contexts: SegContext[] = [];
  const allSiteKeys = new Set<string>();
  const neededDows = new Set<number>();
  const neededHours = new Set<number>();

  for (const row of measuredRows) {
    const tz = timeZoneAt(row.lat, row.lng);
    const local =
      tz && !isFractionalHourTimezone(tz, asOfDate) ? localTimeInTimezone(asOfDate, tz) : null;
    let lookupDow: number | null = null;
    let lookupHour: number | null = null;
    let holidayAdjusted = false;
    if (local && typicalEligible) {
      const jurisdiction = resolveHolidayJurisdiction({
        country: row.source_country,
        subdivision: row.source_subdivision,
        source: row.primary_source,
        region: row.road_region,
        overrides,
      });
      holidayAdjusted =
        local.dow >= 1 && local.dow <= 5 && isPublicHoliday(jurisdiction, local.localDate);
      lookupDow = holidayAdjusted ? 0 : local.dow;
      lookupHour = local.hour;
      neededDows.add(lookupDow);
      neededHours.add(lookupHour);
    }
    const siteKeys = row.speed_site_keys ?? [];
    for (const k of siteKeys) allSiteKeys.add(k);

    const speedObservedIso = toIso(row.speed_observed_at) ?? asOfIso;
    const speedObservedMs = Date.parse(speedObservedIso);
    const localHourValidMs = (
      tz ? nextLocalHourValidUntil(asOfDate, tz) : new Date(asOfMs + 65 * 60_000)
    ).getTime();
    const speedExpiryMs = Number.isFinite(speedObservedMs)
      ? speedObservedMs + SPEED_FRESHNESS_MS
      : asOfMs + SPEED_FRESHNESS_MS;
    const validUntilIso = new Date(Math.min(localHourValidMs, speedExpiryMs)).toISOString();

    contexts.push({
      row,
      tz,
      lookupDow,
      lookupHour,
      holidayAdjusted,
      speedObservedIso,
      validUntilIso,
      siteKeys,
    });
  }

  // 3. Batch-fetch cohort-matched site typical baselines from sensor_typical_baseline
  // along with their captured historical receipt credits and active holiday fingerprint.
  const baselineMap = new Map<string, TypicalBaselineRow>();
  if (typicalEligible && allSiteKeys.size > 0 && neededDows.size > 0 && neededHours.size > 0) {
    const baseRows = await sql<TypicalBaselineRow[]>`
      SELECT
        b.subject_key,
        b.dow,
        b.tod_hour,
        b.speed_p50_kph,
        b.speed_p25_kph,
        b.contributing,
        b.lineage_complete,
        b.permission_licenses,
        (
          SELECT conditions.flow_credit_union(jsonb_agg(r.contributors))
          FROM unnest(b.contributor_receipt_ids) ids
          JOIN conditions.contributor_receipt r
            ON r.id = ids AND r.version = ${CONTRIBUTOR_RECEIPT_VERSION}
        ) AS receipt_credits,
        (
          conditions.flow_evidence_public(b.contributing, b.lineage_complete, b.permission_licenses)
          AND conditions.flow_receipt_permissions(
            b.contributor_receipt_ids,
            b.lineage_complete,
            ${CONTRIBUTOR_RECEIPT_VERSION}
          ) IS NOT NULL
        ) AS is_public
      FROM conditions.sensor_typical_baseline b
      WHERE b.subject_key = ANY(${[...allSiteKeys]}::text[])
        AND b.dow = ANY(${[...neededDows]}::smallint[])
        AND b.tod_hour = ANY(${[...neededHours]}::smallint[])
        AND b.holiday_fingerprint = ${fingerprint}`;
    for (const b of baseRows) {
      baselineMap.set(`${b.subject_key}|${b.dow}|${b.tod_hour}`, b);
    }
  }

  // 4. Load persisted anomaly state machine rows for this scope.
  const segIds = contexts.map((c) => c.row.segment_id);
  const stateRows = await sql<StateRow[]>`
    SELECT
      segment_id, cohort_key, samples, state, pending_count,
      first_qualifying_at, irregularity_since, last_trend, last_speed_at
    FROM conditions.segment_anomaly_state
    WHERE scope = ${scope} AND segment_id = ANY(${segIds}::text[])`;
  const prevStateBySeg = new Map<string, PersistedAnomalyState>();
  for (const s of stateRows) {
    prevStateBySeg.set(s.segment_id, {
      cohortKey: s.cohort_key,
      samples: Array.isArray(s.samples) ? s.samples : [],
      state: s.state,
      pendingCount: s.pending_count,
      firstQualifyingAt: toIso(s.first_qualifying_at),
      irregularitySince: toIso(s.irregularity_since),
      lastTrend: s.last_trend,
      lastSpeedAt: toIso(s.last_speed_at) ?? asOfIso,
    });
  }

  // 5. Evaluate each segment's typical comparison, trend, and anomaly state machine.
  const statesToUpsert: Array<{ segmentId: string; state: PersistedAnomalyState }> = [];
  const anomalyDrafts = new Map<string, SegmentAnomalyWrite>();
  const contextBySeg = new Map<string, SegContext>();
  const activeSegIds: string[] = [];

  for (const ctx of contexts) {
    const {
      row,
      lookupDow,
      lookupHour,
      holidayAdjusted,
      speedObservedIso,
      validUntilIso,
      siteKeys,
    } = ctx;
    contextBySeg.set(row.segment_id, ctx);

    // Match typical baselines 1:1 with the EXACT live speed site cohort.
    let typicalKph: number | null = null;
    let typicalP25Kph: number | null = null;
    let matchedBaselines: TypicalBaselineRow[] = [];
    if (lookupDow !== null && lookupHour !== null && siteKeys.length > 0) {
      const found: TypicalBaselineRow[] = [];
      let allMatched = true;
      for (const sk of siteKeys) {
        const hit = baselineMap.get(`${sk}|${lookupDow}|${lookupHour}`);
        if (!hit || (scope === "public" && !hit.is_public)) {
          allMatched = false;
          break;
        }
        found.push(hit);
      }
      if (allMatched && found.length === siteKeys.length) {
        matchedBaselines = found;
        typicalKph = found.reduce((sum, b) => sum + b.speed_p50_kph, 0) / found.length;
        typicalP25Kph = found.reduce((sum, b) => sum + b.speed_p25_kph, 0) / found.length;
      }
    }

    // Speed-only rights evidence (live speed contributor(s)).
    const speedSources = unionSortedStrings([
      row.primary_source ? [row.primary_source] : (row.contributing ?? []),
    ]);
    const speedLineageOk = Boolean(row.speed_lineage_complete);
    const speedPerms = row.speed_permission_licenses;
    const speedCredits = row.field_contributors?.["speed"] ?? [];

    const baseCohortKey =
      row.speed_cohort_key ?? `${row.primary_source ?? "unknown"}|${row.segment_id}`;
    // Fence public rolling buffers and hysteresis to live speed rights evidence
    // so any contributor/license change resets buffered history fail-closed.
    const cohortKey =
      scope === "public"
        ? `${baseCohortKey}|ev:${evidenceDigest(speedSources, speedPerms)}`
        : baseCohortKey;
    const step = advanceAnomalyState(prevStateBySeg.get(row.segment_id) ?? null, {
      asOfMs,
      highway: row.highway,
      lengthM: row.length_m,
      currentKph: row.current_kph,
      speedObservedAt: speedObservedIso,
      cohortKey,
      readingDigest: row.speed_reading_digest ?? undefined,
      typicalKph,
      typicalP25Kph,
      freeFlowKph: row.free_flow_kph,
    });

    if (step.stateChanged) {
      statesToUpsert.push({ segmentId: row.segment_id, state: step.nextState });
    }

    const hasTypical = typicalKph !== null && step.typicalRatio !== null;
    const hasTrend = step.trend.trend !== null;
    if (!hasTypical && !hasTrend) continue;

    const baselineCredits = matchedBaselines.map((b) => b.receipt_credits);

    // Typical / anomaly rights = union(live speed, matched typical baseline rows).
    const typicalContributing = hasTypical
      ? unionSortedStrings([speedSources, ...matchedBaselines.map((b) => b.contributing)])
      : null;
    const typicalLineageComplete =
      hasTypical && speedLineageOk && matchedBaselines.every((b) => b.lineage_complete);
    const typicalPermissionLicenses = hasTypical
      ? unionPermissionLicenses([speedPerms, ...matchedBaselines.map((b) => b.permission_licenses)])
      : null;

    // Trend rights = live speed (+ typical baseline if typical supplied deadband,
    // + non-OSM free-flow evidence if free-flow supplied deadband).
    const freeFlowHasNonOsm =
      step.trend.usedFreeFlowForDeadband &&
      (row.field_sources?.["freeFlow"] ?? []).some((s) => s !== "openstreetmap");
    const trendContributing = hasTrend
      ? unionSortedStrings([
          speedSources,
          step.trend.usedTypicalForDeadband ? typicalContributing : null,
          freeFlowHasNonOsm ? row.contributing : null,
        ])
      : null;
    const trendLineageComplete = hasTrend
      ? speedLineageOk &&
        (!step.trend.usedTypicalForDeadband || typicalLineageComplete) &&
        (!freeFlowHasNonOsm || Boolean(row.field_lineage_complete?.["freeFlow"]))
      : false;
    const trendPermissionLicenses = hasTrend
      ? unionPermissionLicenses([
          speedPerms,
          ...(step.trend.usedTypicalForDeadband ? [typicalPermissionLicenses] : []),
          ...(freeFlowHasNonOsm ? [row.permission_licenses] : []),
        ])
      : null;

    const fieldContributors: Record<string, unknown[]> = {};
    const fieldSources: Record<string, string[]> = {};
    const fieldLineageComplete: Record<string, boolean> = {};

    const typicalCredits = hasTypical ? unionCredits([speedCredits, ...baselineCredits]) : [];
    if (hasTypical) {
      fieldContributors["typical"] = typicalCredits;
      fieldSources["typical"] = extractSourceIdsFromCredits(typicalCredits);
      fieldLineageComplete["typical"] = typicalLineageComplete;
    }
    if (hasTrend) {
      const tc = unionCredits([
        speedCredits,
        ...(step.trend.usedTypicalForDeadband ? baselineCredits : []),
        ...(step.trend.usedFreeFlowForDeadband ? [row.field_contributors?.["freeFlow"]] : []),
      ]);
      fieldContributors["trend"] = tc;
      fieldSources["trend"] = extractSourceIdsFromCredits(tc);
      fieldLineageComplete["trend"] = trendLineageComplete;
    }
    if (step.irregularityLevel !== null) {
      activeSegIds.push(row.segment_id);
      fieldContributors["anomaly"] = typicalCredits;
      fieldSources["anomaly"] = extractSourceIdsFromCredits(typicalCredits);
      fieldLineageComplete["anomaly"] = typicalLineageComplete;
      fieldContributors["cause"] = typicalCredits;
      fieldSources["cause"] = extractSourceIdsFromCredits(typicalCredits);
      fieldLineageComplete["cause"] = typicalLineageComplete;
    }

    anomalyDrafts.set(row.segment_id, {
      segmentId: row.segment_id,
      typicalKph: hasTypical ? typicalKph : null,
      typicalP25Kph: hasTypical ? typicalP25Kph : null,
      typicalRatio: hasTypical ? step.typicalRatio : null,
      projectedDelaySec: hasTypical ? step.projectedDelaySec : null,
      delayRateSecPerKm: hasTypical ? step.delayRateSecPerKm : null,
      holidayAdjusted: hasTypical ? holidayAdjusted : false,
      congestionTrend: step.trend.trend,
      irregularityLevel: step.irregularityLevel,
      irregularityCause: step.irregularityLevel !== null ? "unattributed" : null,
      irregularitySince: step.irregularitySince,
      corridorId: null,
      closureWitness: null,
      evaluatedSpeedDigest: row.speed_reading_digest,
      evaluatedSpeedAt: speedObservedIso,
      causeValidUntil: null,
      validUntil: validUntilIso,
      typicalContributing,
      typicalLineageComplete,
      typicalPermissionLicenses,
      trendContributing,
      trendLineageComplete,
      trendPermissionLicenses,
      causeContributing: step.irregularityLevel !== null ? typicalContributing : null,
      causeLineageComplete: step.irregularityLevel !== null ? typicalLineageComplete : false,
      causePermissionLicenses: step.irregularityLevel !== null ? typicalPermissionLicenses : null,
      fieldSources,
      fieldContributors,
      fieldLineageComplete,
    });
  }

  // 6. Canonical closure attribution + corridor stitching for active irregularities.
  let corridors: StitchedCorridor[] = [];

  if (activeSegIds.length > 0) {
    // 6a. Find 1-hop non-link downstream neighbors for active segments (used for closure attribution
    // and corridor bridge discovery).
    const adjEdges = await sql<
      Array<{
        from_segment_id: string;
        to_segment_id: string;
        is_link_transition: boolean;
        bearing_delta_deg: number;
      }>
    >`
      SELECT from_segment_id, to_segment_id, is_link_transition, bearing_delta_deg
      FROM conditions.segment_adjacency
      WHERE from_segment_id = ANY(${activeSegIds}::text[])
         OR to_segment_id = ANY(${activeSegIds}::text[])`;

    const downstreamBySeg = new Map<string, string[]>();
    const closureLookupSet = new Set<string>(activeSegIds);
    const bridgeCandidateIds = new Set<string>();
    const activeSet = new Set(activeSegIds);

    for (const e of adjEdges) {
      if (e.is_link_transition || e.bearing_delta_deg > 60) continue;
      if (activeSet.has(e.from_segment_id)) {
        const list = downstreamBySeg.get(e.from_segment_id) ?? [];
        list.push(e.to_segment_id);
        downstreamBySeg.set(e.from_segment_id, list);
        closureLookupSet.add(e.to_segment_id);
        if (!activeSet.has(e.to_segment_id)) bridgeCandidateIds.add(e.to_segment_id);
      }
      if (activeSet.has(e.to_segment_id) && !activeSet.has(e.from_segment_id)) {
        bridgeCandidateIds.add(e.from_segment_id);
      }
    }

    // 6b. Query bound canonical closure/all_lanes_closed effects on active + 1-hop downstream segments,
    // matching packages/core/src/segment-conditions.ts binding-resolution semantics exactly.
    const closureRows = await sql<ClosureCandidateRow[]>`
      SELECT
        rs_bind.segment_id,
        s.id AS situation_id,
        se.effect_id,
        s.source_id,
        COALESCE(src.restricted, true) AS source_restricted,
        EXISTS (
          SELECT 1 FROM conditions.public_license_policy p WHERE p.license = src.license
        ) AS source_public_license,
        COALESCE(src.credit_name, src.operator) AS source_name,
        src.credit_url AS source_url,
        src.attribution AS source_attribution,
        s.record #>> '{provenance,attribution,license}' AS captured_license,
        conditions.flow_credit(
          s.source_id,
          s.record #> '{provenance,attribution}',
          COALESCE(s.record #> '{provenance,upstream}', '[]'::jsonb)
        ) AS captured_credits,
        s.kind,
        COALESCE(
          (SELECT p -> 'validity'
             FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(s.record #> '{details,phases}') = 'array'
                    THEN s.record #> '{details,phases}' ELSE '[]'::jsonb END
             ) p
            WHERE se.phase_id <> '' AND p ->> 'id' = se.phase_id
            LIMIT 1),
          s.record -> 'validity'
        ) AS validity,
        se.value AS effect,
        s.expires_at,
        CASE
          WHEN s.record #> '{provenance,upstream}' IS NULL THEN ARRAY[]::text[]
          WHEN jsonb_typeof(s.record #> '{provenance,upstream}') <> 'array' THEN ARRAY['']::text[]
          ELSE ARRAY(
            SELECT l.license
            FROM jsonb_array_elements(s.record #> '{provenance,upstream}') u
            CROSS JOIN LATERAL (
              VALUES
                (CASE WHEN jsonb_typeof(u) <> 'object' THEN '' END),
                (CASE WHEN jsonb_typeof(u) = 'object' AND u ? 'license' THEN COALESCE(u ->> 'license', '') END),
                (CASE WHEN jsonb_typeof(u) = 'object' AND u ? 'source' THEN COALESCE(u #>> '{source,attribution,license}', '') END),
                (CASE WHEN jsonb_typeof(u) = 'object' AND NOT (u ? 'license') AND NOT (u ? 'source') THEN '' END)
            ) l(license)
            WHERE l.license IS NOT NULL
          )
        END AS upstream_licenses
      FROM conditions.record_segment rs_bind
      JOIN conditions.record_binding rb
        ON rb.record_class = 'situation'
       AND rb.record_id = rs_bind.record_id
       AND rb.effect_id = rs_bind.effect_id
       AND rb.status IN ('exact', 'likely')
       AND rb.resolver_version = ${resolverVersion}
      JOIN conditions.road_graph_state graph
        ON graph.singleton IS TRUE
       AND graph.status = 'ready'
       AND graph.generation = rb.graph_generation
      JOIN conditions.situation s
        ON s.id = rb.record_id
       AND s.revision = rb.record_revision
       AND s.domain = 'roads'
       AND s.tombstoned_at IS NULL
       AND (s.origin <> 'crowd' OR s.routing_eligible IS TRUE)
       AND (s.expires_at IS NULL OR s.expires_at > ${asOfIso}::timestamptz)
      LEFT JOIN conditions.source_status ss
        ON ss.source = s.source_id
      JOIN conditions.situation_effect se
        ON se.situation_id = s.id
       AND se.kind IN ('closure', 'lane_restriction')
       AND rb.effect_id = CASE
         WHEN jsonb_typeof(se.value #> '{location,geometry}') = 'object'
           OR se.value -> 'location' ? 'fuzziness'
         THEN se.effect_id
         WHEN se.value -> 'location' IS NULL AND se.value ? 'direction'
           AND se.value -> 'direction' IS DISTINCT FROM s.record #> '{location,direction}'
         THEN se.effect_id
         WHEN se.value -> 'location' IS NULL AND se.kind = 'closure'
           AND se.value ->> 'scope' = 'ramp'
         THEN se.effect_id
         WHEN se.value -> 'location' IS NULL THEN ''
       END
      JOIN conditions.source src ON src.id = s.source_id
      WHERE rs_bind.record_class = 'situation'
        AND rs_bind.segment_id = ANY(${[...closureLookupSet]}::text[])
        AND (ss.freshness_deadline IS NULL OR ss.freshness_deadline > ${asOfIso}::timestamptz)`;

    // Fetch public license set once when scope === 'public' so captured primary + upstream licenses can be verified.
    let publicLicenseSet: Set<string> | null = null;
    if (scope === "public" && closureRows.length > 0) {
      const licRows = await sql<{ license: string }[]>`
        SELECT license FROM conditions.public_license_policy`;
      publicLicenseSet = new Set(licRows.map((r) => r.license));
    }

    const witnessBySeg = new Map<string, ClosureWitness>();
    for (const c of closureRows) {
      if (!closesRoad(c.effect)) continue;
      if (!appliesToCars(c.effect.applicability)) continue;
      if (routingBlockers(c.effect).length > 0) continue;
      const effState = effectStateAt(c.effect, c.validity, asOfDate);
      if (effState.state !== "active") continue;

      // Validate captured primary + upstream licenses fail-closed (any missing/empty sentinel denies).
      const upstream = c.upstream_licenses ?? [];
      const hasMissingUpstream = upstream.some((l) => !l || l.trim() === "");
      const capturedLicense = c.captured_license?.trim() || null;
      const licenses =
        capturedLicense && !hasMissingUpstream
          ? unionPermissionLicenses([[capturedLicense], ...(upstream.length > 0 ? [upstream] : [])])
          : null;

      const capturedCredits = Array.isArray(c.captured_credits) ? c.captured_credits : [];
      if (scope === "public") {
        if (c.source_restricted || !c.source_public_license) continue;
        if (
          !licenses ||
          licenses.length === 0 ||
          !publicLicenseSet ||
          licenses.some((l) => !publicLicenseSet!.has(l)) ||
          capturedCredits.length === 0
        ) {
          continue;
        }
      }

      // Compute witness validUntil = earliest of nextTransitionAt and situation expires_at.
      const candidatesMs: number[] = [];
      if (effState.nextTransitionAt) {
        const ms = Date.parse(effState.nextTransitionAt);
        if (Number.isFinite(ms)) candidatesMs.push(ms);
      }
      const expIso = toIso(c.expires_at);
      if (expIso) {
        const ms = Date.parse(expIso);
        if (Number.isFinite(ms)) candidatesMs.push(ms);
      }
      const witnessValidUntil =
        candidatesMs.length > 0 ? new Date(Math.min(...candidatesMs)).toISOString() : null;

      const fallbackCredit =
        capturedCredits.length > 0
          ? capturedCredits
          : [
              {
                sourceId: c.source_id,
                ...(c.source_name ? { name: c.source_name } : {}),
                ...(c.source_url ? { url: c.source_url } : {}),
                ...(c.source_attribution ? { attributionText: c.source_attribution } : {}),
              },
            ];

      const existing = witnessBySeg.get(c.segment_id);
      if (!existing || c.situation_id.localeCompare(existing.situationId) < 0) {
        witnessBySeg.set(c.segment_id, {
          situationId: c.situation_id,
          effectId: c.effect_id,
          sourceId: c.source_id,
          kind: c.kind,
          validUntil: witnessValidUntil,
          licenses,
          credits: fallbackCredit,
        });
      }
    }

    // Apply closure witnesses to active segments (self first, then 1-hop non-link downstream).
    for (const segId of activeSegIds) {
      const draft = anomalyDrafts.get(segId);
      if (!draft) continue;
      let witness = witnessBySeg.get(segId) ?? null;
      if (!witness) {
        const downstreams = downstreamBySeg.get(segId) ?? [];
        for (const ds of downstreams) {
          const hit = witnessBySeg.get(ds);
          if (hit) {
            witness = hit;
            break;
          }
        }
      }
      if (witness) {
        draft.irregularityCause = "closure_associated";
        draft.closureWitness = witness;
        // Track closure witness expiry separately so a short-lived closure never
        // hides the underlying speed anomaly on the same row.
        draft.causeValidUntil = witness.validUntil;
        draft.causeContributing = unionSortedStrings([
          draft.typicalContributing,
          [witness.sourceId],
        ]);
        draft.causePermissionLicenses = unionPermissionLicenses([
          draft.typicalPermissionLicenses,
          witness.licenses,
        ]);
        draft.causeLineageComplete =
          draft.typicalLineageComplete && Boolean(witness.licenses && witness.licenses.length > 0);
        const causeCredits = unionCredits([draft.fieldContributors["cause"], witness.credits]);
        draft.fieldContributors["cause"] = causeCredits;
        draft.fieldSources["cause"] = extractSourceIdsFromCredits(causeCredits);
        draft.fieldLineageComplete["cause"] = draft.causeLineageComplete;
      }
    }

    // 6c. Load candidate unmeasured/estimated <= 500 m oneway bridge segments + their adjacency edges.
    const bridgeNodes: CorridorSegmentNode[] = [];
    const validBridgeIds: string[] = [];
    const allCorridorEdges: CorridorAdjacencyEdge[] = adjEdges.map((e) => ({
      fromSegmentId: e.from_segment_id,
      toSegmentId: e.to_segment_id,
      isLinkTransition: e.is_link_transition,
      bearingDeltaDeg: e.bearing_delta_deg,
    }));

    if (bridgeCandidateIds.size > 0) {
      const bridgeRows = await sql<
        Array<{
          segment_id: string;
          highway: string;
          ref: string | null;
          ref_tokens: string[] | null;
          length_m: number;
          geom_json: GeoLineString;
        }>
      >`
        SELECT
          rs.segment_id,
          rs.highway,
          rs.ref,
          rs.ref_tokens,
          rs.length_m,
          ST_AsGeoJSON(rs.geom)::jsonb AS geom_json
        FROM conditions.road_segment rs
        LEFT JOIN ${speedTable} sp ON sp.segment_id = rs.segment_id
        WHERE rs.segment_id = ANY(${[...bridgeCandidateIds]}::text[])
          AND rs.oneway IS TRUE
          AND rs.length_m <= ${MAX_CORRIDOR_BRIDGE_METERS}
          AND (sp.segment_id IS NULL OR sp.is_estimated IS TRUE)`;

      for (const b of bridgeRows) {
        validBridgeIds.push(b.segment_id);
        bridgeNodes.push({
          segmentId: b.segment_id,
          highway: b.highway,
          ref: b.ref,
          refTokens: b.ref_tokens ?? [],
          lengthM: b.length_m,
          coordinates: b.geom_json?.coordinates ?? [],
          isActive: false,
          currentKph: null,
          typicalKph: null,
          projectedDelaySec: 0,
          congestionTrend: null,
          irregularityCause: null,
          irregularitySince: null,
          validUntil: null,
          holidayAdjusted: false,
        });
      }

      if (validBridgeIds.length > 0) {
        const bridgeAdj = await sql<
          Array<{
            from_segment_id: string;
            to_segment_id: string;
            is_link_transition: boolean;
            bearing_delta_deg: number;
          }>
        >`
          SELECT from_segment_id, to_segment_id, is_link_transition, bearing_delta_deg
          FROM conditions.segment_adjacency
          WHERE from_segment_id = ANY(${validBridgeIds}::text[])
             OR to_segment_id = ANY(${validBridgeIds}::text[])`;
        const seenEdge = new Set(
          allCorridorEdges.map((e) => `${e.fromSegmentId}->${e.toSegmentId}`),
        );
        for (const e of bridgeAdj) {
          const k = `${e.from_segment_id}->${e.to_segment_id}`;
          if (!seenEdge.has(k)) {
            seenEdge.add(k);
            allCorridorEdges.push({
              fromSegmentId: e.from_segment_id,
              toSegmentId: e.to_segment_id,
              isLinkTransition: e.is_link_transition,
              bearingDeltaDeg: e.bearing_delta_deg,
            });
          }
        }
      }
    }

    // 6d. Compute full-graph same-class, same-ref (or both-unref same-highway)
    // non-link physical degrees for candidate nodes so mainline forks/merges into
    // normal or unbridged branches stop stitching without splitting at service roads
    // or cross-class branches.
    const physicalDegrees = new Map<string, { out: number; in: number }>();
    const candidateNodeIds = [...new Set([...activeSegIds, ...validBridgeIds])];
    if (candidateNodeIds.length > 0) {
      const degRows = await sql<Array<{ segment_id: string; out_deg: number; in_deg: number }>>`
        WITH nodes(segment_id) AS (
          SELECT unnest(${candidateNodeIds}::text[])
        ),
        eligible_edges AS (
          SELECT e.from_segment_id, e.to_segment_id
          FROM conditions.segment_adjacency e
          JOIN conditions.road_segment a ON a.segment_id = e.from_segment_id
          JOIN conditions.road_segment b ON b.segment_id = e.to_segment_id
          WHERE (
              e.from_segment_id = ANY(${candidateNodeIds}::text[])
              OR e.to_segment_id = ANY(${candidateNodeIds}::text[])
            )
            AND NOT e.is_link_transition
            AND e.bearing_delta_deg <= 60.0
            AND (
              CASE
                WHEN a.highway IN ('motorway', 'trunk', 'motorway_link', 'trunk_link') THEN 'highway'
                WHEN a.highway IN ('primary', 'secondary', 'primary_link', 'secondary_link') THEN 'arterial'
                ELSE 'urban'
              END
            ) = (
              CASE
                WHEN b.highway IN ('motorway', 'trunk', 'motorway_link', 'trunk_link') THEN 'highway'
                WHEN b.highway IN ('primary', 'secondary', 'primary_link', 'secondary_link') THEN 'arterial'
                ELSE 'urban'
              END
            )
            AND (
              e.same_ref IS TRUE
              OR (
                COALESCE(cardinality(a.ref_tokens), 0) = 0
                AND COALESCE(cardinality(b.ref_tokens), 0) = 0
                AND e.same_highway IS TRUE
              )
            )
        ),
        out_counts AS (
          SELECT from_segment_id AS segment_id, count(*)::int AS deg
          FROM eligible_edges
          WHERE from_segment_id = ANY(${candidateNodeIds}::text[])
          GROUP BY from_segment_id
        ),
        in_counts AS (
          SELECT to_segment_id AS segment_id, count(*)::int AS deg
          FROM eligible_edges
          WHERE to_segment_id = ANY(${candidateNodeIds}::text[])
          GROUP BY to_segment_id
        )
        SELECT
          n.segment_id,
          COALESCE(o.deg, 0) AS out_deg,
          COALESCE(i.deg, 0) AS in_deg
        FROM nodes n
        LEFT JOIN out_counts o ON o.segment_id = n.segment_id
        LEFT JOIN in_counts i ON i.segment_id = n.segment_id`;
      for (const r of degRows) {
        physicalDegrees.set(r.segment_id, { out: r.out_deg, in: r.in_deg });
      }
    }

    // Fetch full LineString GeoJSON only for active anomalous segments (not all measured segments).
    const activeGeomRows = await sql<Array<{ segment_id: string; geom_json: GeoLineString }>>`
      SELECT segment_id, ST_AsGeoJSON(geom)::jsonb AS geom_json
      FROM conditions.road_segment
      WHERE segment_id = ANY(${activeSegIds}::text[])`;
    const activeGeomBySeg = new Map(activeGeomRows.map((r) => [r.segment_id, r.geom_json]));

    // 6e. Build CorridorSegmentNode list (active anomalous segments + eligible <=500 m bridges).
    const corridorNodes: CorridorSegmentNode[] = [...bridgeNodes];
    for (const segId of activeSegIds) {
      const ctx = contextBySeg.get(segId)!;
      const draft = anomalyDrafts.get(segId)!;
      corridorNodes.push({
        segmentId: segId,
        highway: ctx.row.highway,
        ref: ctx.row.ref,
        refTokens: ctx.row.ref_tokens ?? [],
        lengthM: ctx.row.length_m,
        coordinates: activeGeomBySeg.get(segId)?.coordinates ?? [],
        isActive: true,
        currentKph: ctx.row.current_kph,
        typicalKph: draft.typicalKph,
        projectedDelaySec: draft.projectedDelaySec ?? 0,
        congestionTrend: draft.congestionTrend,
        irregularityLevel: draft.irregularityLevel,
        irregularityCause: draft.irregularityCause,
        irregularitySince: draft.irregularitySince ?? asOfIso,
        validUntil: draft.validUntil,
        holidayAdjusted: draft.holidayAdjusted,
      });
    }

    corridors = stitchAnomalousCorridors(scope, corridorNodes, allCorridorEdges, physicalDegrees);
    for (const c of corridors) {
      for (const segId of c.activeSegmentIds) {
        const draft = anomalyDrafts.get(segId);
        if (draft) draft.corridorId = c.corridorId;
      }
    }
  }

  // 7. Atomically commit state updates, segment_anomaly, and segment_corridor_anomaly for this scope.
  const anomaliesList = [...anomalyDrafts.values()];

  await sql.begin(async (tx) => {
    if (statementTimeoutMs > 0) {
      await tx.unsafe(`SET LOCAL statement_timeout = '${Math.trunc(statementTimeoutMs)}ms'`);
    }

    if (statesToUpsert.length > 0) {
      const payload = statesToUpsert.map((s) => ({
        segment_id: s.segmentId,
        scope,
        cohort_key: s.state.cohortKey,
        samples: s.state.samples,
        state: s.state.state,
        pending_count: s.state.pendingCount,
        first_qualifying_at: s.state.firstQualifyingAt,
        irregularity_since: s.state.irregularitySince,
        last_trend: s.state.lastTrend,
        last_speed_at: s.state.lastSpeedAt,
        updated_at: asOfIso,
      }));
      await tx`
        INSERT INTO conditions.segment_anomaly_state (
          segment_id, scope, cohort_key, samples, state, pending_count,
          first_qualifying_at, irregularity_since, last_trend, last_speed_at, updated_at
        )
        SELECT
          x.segment_id, x.scope, x.cohort_key, x.samples, x.state, x.pending_count,
          x.first_qualifying_at, x.irregularity_since, x.last_trend, x.last_speed_at, x.updated_at
        FROM jsonb_to_recordset(${tx.json(payload as never)}) AS x(
          segment_id text, scope text, cohort_key text, samples jsonb, state text,
          pending_count smallint, first_qualifying_at timestamptz, irregularity_since timestamptz,
          last_trend text, last_speed_at timestamptz, updated_at timestamptz
        )
        ON CONFLICT (segment_id, scope) DO UPDATE SET
          cohort_key = EXCLUDED.cohort_key,
          samples = EXCLUDED.samples,
          state = EXCLUDED.state,
          pending_count = EXCLUDED.pending_count,
          first_qualifying_at = EXCLUDED.first_qualifying_at,
          irregularity_since = EXCLUDED.irregularity_since,
          last_trend = EXCLUDED.last_trend,
          last_speed_at = EXCLUDED.last_speed_at,
          updated_at = EXCLUDED.updated_at`;
    }

    await tx`
      DELETE FROM conditions.segment_anomaly_state
      WHERE scope = ${scope} AND updated_at < ${asOfIso}::timestamptz - interval '2 hours'`;

    await tx`DELETE FROM conditions.segment_anomaly WHERE scope = ${scope}`;
    if (anomaliesList.length > 0) {
      const payload = anomaliesList.map((a) => ({
        segment_id: a.segmentId,
        scope,
        typical_kph: a.typicalKph,
        typical_p25_kph: a.typicalP25Kph,
        typical_ratio: a.typicalRatio,
        projected_delay_sec: a.projectedDelaySec,
        delay_rate_sec_per_km: a.delayRateSecPerKm,
        holiday_adjusted: a.holidayAdjusted,
        congestion_trend: a.congestionTrend,
        irregularity_level: a.irregularityLevel,
        irregularity_cause: a.irregularityCause,
        irregularity_since: a.irregularitySince,
        corridor_id: a.corridorId,
        closure_witness: a.closureWitness,
        evaluated_speed_digest: a.evaluatedSpeedDigest,
        evaluated_speed_at: a.evaluatedSpeedAt,
        cause_valid_until: a.causeValidUntil,
        valid_until: a.validUntil,
        typical_contributing: a.typicalContributing,
        typical_lineage_complete: a.typicalLineageComplete,
        typical_permission_licenses: a.typicalPermissionLicenses,
        trend_contributing: a.trendContributing,
        trend_lineage_complete: a.trendLineageComplete,
        trend_permission_licenses: a.trendPermissionLicenses,
        cause_contributing: a.causeContributing,
        cause_lineage_complete: a.causeLineageComplete,
        cause_permission_licenses: a.causePermissionLicenses,
        field_sources: a.fieldSources,
        field_contributors: a.fieldContributors,
        field_lineage_complete: a.fieldLineageComplete,
        updated_at: asOfIso,
      }));
      await tx`
        INSERT INTO conditions.segment_anomaly (
          segment_id, scope, typical_kph, typical_p25_kph, typical_ratio,
          projected_delay_sec, delay_rate_sec_per_km, holiday_adjusted,
          congestion_trend, irregularity_level, irregularity_cause, irregularity_since,
          corridor_id, closure_witness, evaluated_speed_digest, evaluated_speed_at,
          cause_valid_until, valid_until,
          typical_contributing, typical_lineage_complete, typical_permission_licenses,
          trend_contributing, trend_lineage_complete, trend_permission_licenses,
          cause_contributing, cause_lineage_complete, cause_permission_licenses,
          field_sources, field_contributors, field_lineage_complete, updated_at
        )
        SELECT
          x.segment_id, x.scope, x.typical_kph, x.typical_p25_kph, x.typical_ratio,
          x.projected_delay_sec, x.delay_rate_sec_per_km, x.holiday_adjusted,
          x.congestion_trend, x.irregularity_level, x.irregularity_cause, x.irregularity_since,
          x.corridor_id, x.closure_witness, x.evaluated_speed_digest, x.evaluated_speed_at,
          x.cause_valid_until, x.valid_until,
          x.typical_contributing, x.typical_lineage_complete, x.typical_permission_licenses,
          x.trend_contributing, x.trend_lineage_complete, x.trend_permission_licenses,
          x.cause_contributing, x.cause_lineage_complete, x.cause_permission_licenses,
          x.field_sources, x.field_contributors, x.field_lineage_complete, x.updated_at
        FROM jsonb_to_recordset(${tx.json(payload as never)}) AS x(
          segment_id text, scope text, typical_kph double precision, typical_p25_kph double precision,
          typical_ratio double precision, projected_delay_sec double precision,
          delay_rate_sec_per_km double precision, holiday_adjusted boolean,
          congestion_trend text, irregularity_level text, irregularity_cause text,
          irregularity_since timestamptz, corridor_id text, closure_witness jsonb,
          evaluated_speed_digest text, evaluated_speed_at timestamptz,
          cause_valid_until timestamptz, valid_until timestamptz,
          typical_contributing text[], typical_lineage_complete boolean, typical_permission_licenses text[],
          trend_contributing text[], trend_lineage_complete boolean, trend_permission_licenses text[],
          cause_contributing text[], cause_lineage_complete boolean, cause_permission_licenses text[],
          field_sources jsonb, field_contributors jsonb, field_lineage_complete jsonb,
          updated_at timestamptz
        )`;
    }

    await tx`DELETE FROM conditions.segment_corridor_anomaly WHERE scope = ${scope}`;
    if (corridors.length > 0) {
      const corridorPayload = corridors.map((c) => {
        const constituents = c.activeSegmentIds
          .map((id) => anomalyDrafts.get(id))
          .filter((d): d is SegmentAnomalyWrite => d !== undefined);
        const contributing = unionSortedStrings(constituents.map((d) => d.typicalContributing));
        const lineageComplete =
          constituents.length > 0 && constituents.every((d) => d.typicalLineageComplete);
        const permissionLicenses = unionPermissionLicenses(
          constituents.map((d) => d.typicalPermissionLicenses),
        );
        const causeContributing = unionSortedStrings(constituents.map((d) => d.causeContributing));
        const causeLineageComplete =
          constituents.length > 0 && constituents.every((d) => d.causeLineageComplete);
        const causePermissionLicenses = unionPermissionLicenses(
          constituents.map((d) => d.causePermissionLicenses),
        );

        const trendConstituents =
          c.congestionTrend !== null ? constituents.filter((d) => d.congestionTrend !== null) : [];
        const trendContributing =
          trendConstituents.length > 0
            ? unionSortedStrings(trendConstituents.map((d) => d.trendContributing))
            : null;
        const trendLineageComplete =
          trendConstituents.length > 0 && trendConstituents.every((d) => d.trendLineageComplete);
        const trendPermissionLicenses =
          trendConstituents.length > 0
            ? unionPermissionLicenses(trendConstituents.map((d) => d.trendPermissionLicenses))
            : null;

        // Fail-closed corridor cause expiry: earliest expiry among closure witnesses.
        const causeExpiryMs =
          c.irregularityCause === "closure_associated"
            ? constituents
                .map((d) => (d.causeValidUntil ? Date.parse(d.causeValidUntil) : Number.NaN))
                .filter(Number.isFinite)
            : [];
        const causeValidUntil =
          causeExpiryMs.length > 0 ? new Date(Math.min(...causeExpiryMs)).toISOString() : null;

        const anomalyCredits = unionCredits(
          constituents.map((d) => d.fieldContributors["anomaly"]),
        );
        const causeCredits = unionCredits(constituents.map((d) => d.fieldContributors["cause"]));
        const trendCredits =
          trendConstituents.length > 0
            ? unionCredits(trendConstituents.map((d) => d.fieldContributors["trend"]))
            : [];
        const osmCredit = [
          {
            sourceId: "openstreetmap",
            name: "OpenStreetMap",
            url: "https://www.openstreetmap.org/copyright",
            licensing: {
              version: 1,
              bindings: [
                {
                  scope: "data",
                  subject: "OpenStreetMap",
                  license: { kind: "spdx", expression: "ODbL-1.0" },
                },
              ],
            },
            attributionText: "© OpenStreetMap contributors",
          },
        ];

        const fieldSources: Record<string, string[]> = {
          geometry: ["openstreetmap"],
          anomaly: extractSourceIdsFromCredits(anomalyCredits),
          cause: extractSourceIdsFromCredits(causeCredits),
          ...(c.congestionTrend !== null
            ? { trend: extractSourceIdsFromCredits(trendCredits) }
            : {}),
        };
        const fieldContributors: Record<string, unknown[]> = {
          geometry: osmCredit,
          anomaly: anomalyCredits,
          cause: causeCredits,
          ...(c.congestionTrend !== null ? { trend: trendCredits } : {}),
        };
        const fieldLineageComplete: Record<string, boolean> = {
          geometry: true,
          anomaly: lineageComplete,
          cause: causeLineageComplete,
          ...(c.congestionTrend !== null ? { trend: trendLineageComplete } : {}),
        };

        return {
          corridor_id: c.corridorId,
          scope,
          head_segment_id: c.headSegmentId,
          segment_ids: c.segmentIds,
          active_segment_ids: c.activeSegmentIds,
          segment_count: c.segmentIds.length,
          geom_geojson: JSON.stringify(c.geometry),
          highway: c.highway,
          ref: c.ref,
          road_class_tier: c.roadClassTier,
          length_m: c.lengthM,
          current_kph: c.currentKph,
          typical_kph: c.typicalKph,
          typical_ratio: c.typicalRatio,
          projected_delay_sec: c.projectedDelaySec,
          delay_rate_sec_per_km: c.delayRateSecPerKm,
          congestion_trend: c.congestionTrend,
          irregularity_level: c.irregularityLevel,
          irregularity_cause: c.irregularityCause,
          holiday_adjusted: c.holidayAdjusted,
          detected_at: c.detectedAt,
          cause_valid_until: causeValidUntil,
          valid_until: c.validUntil,
          contributing,
          lineage_complete: lineageComplete,
          permission_licenses: permissionLicenses,
          trend_contributing: trendContributing,
          trend_lineage_complete: trendLineageComplete,
          trend_permission_licenses: trendPermissionLicenses,
          cause_contributing: causeContributing,
          cause_lineage_complete: causeLineageComplete,
          cause_permission_licenses: causePermissionLicenses,
          field_sources: fieldSources,
          field_contributors: fieldContributors,
          field_lineage_complete: fieldLineageComplete,
          updated_at: asOfIso,
        };
      });

      await tx`
        INSERT INTO conditions.segment_corridor_anomaly (
          corridor_id, scope, head_segment_id, segment_ids, active_segment_ids, segment_count,
          geom, highway, ref, road_class_tier, length_m,
          current_kph, typical_kph, typical_ratio, projected_delay_sec, delay_rate_sec_per_km,
          congestion_trend, irregularity_level, irregularity_cause, holiday_adjusted,
          detected_at, cause_valid_until, valid_until,
          contributing, lineage_complete, permission_licenses,
          trend_contributing, trend_lineage_complete, trend_permission_licenses,
          cause_contributing, cause_lineage_complete, cause_permission_licenses,
          field_sources, field_contributors, field_lineage_complete, updated_at
        )
        SELECT
          x.corridor_id, x.scope, x.head_segment_id, x.segment_ids, x.active_segment_ids, x.segment_count,
          ST_SetSRID(ST_GeomFromGeoJSON(x.geom_geojson), 4326),
          x.highway, x.ref, x.road_class_tier, x.length_m,
          x.current_kph, x.typical_kph, x.typical_ratio, x.projected_delay_sec, x.delay_rate_sec_per_km,
          x.congestion_trend, x.irregularity_level, x.irregularity_cause, x.holiday_adjusted,
          x.detected_at, x.cause_valid_until, x.valid_until,
          x.contributing, x.lineage_complete, x.permission_licenses,
          x.trend_contributing, x.trend_lineage_complete, x.trend_permission_licenses,
          x.cause_contributing, x.cause_lineage_complete, x.cause_permission_licenses,
          x.field_sources, x.field_contributors, x.field_lineage_complete, x.updated_at
        FROM jsonb_to_recordset(${tx.json(corridorPayload as never)}) AS x(
          corridor_id text, scope text, head_segment_id text, segment_ids text[],
          active_segment_ids text[], segment_count integer, geom_geojson text,
          highway text, ref text, road_class_tier text, length_m double precision,
          current_kph double precision, typical_kph double precision, typical_ratio double precision,
          projected_delay_sec double precision, delay_rate_sec_per_km double precision,
          congestion_trend text, irregularity_level text, irregularity_cause text,
          holiday_adjusted boolean, detected_at timestamptz, cause_valid_until timestamptz,
          valid_until timestamptz,
          contributing text[], lineage_complete boolean, permission_licenses text[],
          trend_contributing text[], trend_lineage_complete boolean, trend_permission_licenses text[],
          cause_contributing text[], cause_lineage_complete boolean, cause_permission_licenses text[],
          field_sources jsonb, field_contributors jsonb, field_lineage_complete jsonb,
          updated_at timestamptz
        )`;
    }
  });

  return {
    evaluated: contexts.length,
    anomaliesWritten: anomaliesList.length,
    activeIrregularities: activeSegIds.length,
    corridorsWritten: corridors.length,
    statesUpdated: statesToUpsert.length,
  };
}

/**
 * Refreshes per-segment unusual-traffic anomalies, congestion trends, canonical
 * closure attribution, and stitched multi-segment corridors independently for
 * `public` and `operator` scopes.
 */
export async function refreshSegmentAnomalies(
  sql: Sql,
  now: () => string,
  opts: RefreshSegmentAnomaliesOpts = {},
): Promise<RefreshSegmentAnomaliesResult> {
  const asOf = now();
  const overrides =
    opts.holidayOverrides ??
    parseHolidayOverrides(process.env.OPENCONDITIONS_HOLIDAY_OVERRIDES, opts.onWarning);
  const fingerprint = holidayCalendarFingerprint(overrides);
  const windowDays = opts.windowDays ?? rollupRetentionDaysFromEnv().hourly;
  const minWindowDays = opts.minWindowDays ?? TYPICAL_MIN_WINDOW_DAYS;
  const typicalEligible = windowDays >= minWindowDays;
  if (!typicalEligible) {
    opts.onWarning?.(
      `Disabling typical-baseline anomalies: hourly rollup window (${windowDays}d) < minimum (${minWindowDays}d)`,
    );
  }
  const cfg: ScopeRefreshConfig = {
    overrides,
    fingerprint,
    typicalEligible,
    resolverVersion: opts.resolverVersion ?? RESOLVER_VERSION,
    statementTimeoutMs: opts.statementTimeoutMs ?? 30_000,
  };

  try {
    const pub = await refreshScopeAnomalies(sql, "public", asOf, cfg);
    const op = await refreshScopeAnomalies(sql, "operator", asOf, cfg);
    console.info(
      `[ingest] segment-anomalies refresh: public(${pub.anomaliesWritten} rows, ${pub.activeIrregularities} active, ${pub.corridorsWritten} corridors) operator(${op.anomaliesWritten} rows, ${op.activeIrregularities} active, ${op.corridorsWritten} corridors)`,
    );
    return { ok: true, asOf, public: pub, operator: op };
  } catch (err) {
    console.error("[ingest] segment-anomalies refresh failed:", err);
    return { ok: false, asOf, public: EMPTY_SUMMARY, operator: EMPTY_SUMMARY };
  }
}
