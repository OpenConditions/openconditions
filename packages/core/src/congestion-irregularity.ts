/**
 * Pure, deterministic traffic irregularity, speed-trend, and delay scoring
 * primitives shared by the ingest anomaly pipeline and canonical congestion
 * enrichment. Zero DB or network dependencies.
 */

export const ROAD_CLASS_TIERS = ["highway", "highway_link", "urban"] as const;
export type RoadClassTier = (typeof ROAD_CLASS_TIERS)[number];

export const CONGESTION_TRENDS = ["improving", "constant", "worsening"] as const;
export type CongestionTrend = (typeof CONGESTION_TRENDS)[number];

export const CORRIDOR_TRENDS = ["improving", "constant", "worsening", "mixed"] as const;
export type CorridorTrend = (typeof CORRIDOR_TRENDS)[number];

export const IRREGULARITY_LEVELS = ["minor", "moderate", "major", "severe"] as const;
export type IrregularityLevel = (typeof IRREGULARITY_LEVELS)[number];

export const IRREGULARITY_CAUSES = ["closure_associated", "unattributed"] as const;
export type IrregularityCause = (typeof IRREGULARITY_CAUSES)[number];

export const ANOMALY_STATES = ["normal", "pending", "active"] as const;
export type AnomalyState = (typeof ANOMALY_STATES)[number];

/** Minimum effective speed (km/h) used when converting speeds to travel time so 0 km/h stays finite. */
export const DELAY_SPEED_FLOOR_KPH = 3;

/** Standstill speed threshold (km/h) below which valid anomalies confirm immediately. */
export const STANDSTILL_KPH = 5;

/** Maximum gap (ms) between consecutive speed readings before trend/state history resets. */
export const MAX_READING_GAP_MS = 20 * 60_000;

/** Maximum rolling buffer retention (ms) — 60 min so 15-min feeds accumulate >= 4 readings. */
export const TREND_BUFFER_MAX_MS = 60 * 60_000;

/** Preferred short trend window (ms) when it already contains >= 4 readings spanning >= 10 min. */
export const TREND_PREFERRED_WINDOW_MS = 30 * 60_000;

/** Minimum chronological span (ms) required across speed samples before reporting any trend. */
export const TREND_MIN_SPAN_MS = 10 * 60_000;

/** Minimum distinct speed timestamps required before reporting any trend (immune to 3-point endpoint outliers). */
export const TREND_MIN_SAMPLES = 4;

/** Maximum buffered speed samples kept per segment state row. */
export const TREND_MAX_SAMPLES = 16;

/** Maximum staleness (ms) of the newest speed reading before trend/anomaly clears. */
export const SPEED_FRESHNESS_MS = 15 * 60_000;

/** Tolerance (ms) for slight upstream clock skew into the future before ignoring a reading. */
export const FUTURE_CLOCK_TOLERANCE_MS = 2 * 60_000;

/** Maps an OSM `highway` tag to a road-class tier; `*_link` is distinct so ramps don't split mainlines. */
export function roadClassTierOf(highway: string): RoadClassTier {
  if (highway === "motorway" || highway === "trunk") return "highway";
  if (highway === "motorway_link" || highway === "trunk_link") return "highway_link";
  return "urban";
}

export interface NetDelayMetrics {
  typicalRatio: number;
  delayRateSecPerKm: number;
  projectedDelaySec: number;
}

/**
 * Computes projected excess traversal time relative to `typicalKph` over `lengthM`
 * using the `DELAY_SPEED_FLOOR_KPH` floor so standstill readings stay finite.
 */
export function computeNetDelay(
  currentKph: number,
  typicalKph: number,
  lengthM: number,
): NetDelayMetrics | null {
  if (
    !Number.isFinite(currentKph) ||
    currentKph < 0 ||
    !Number.isFinite(typicalKph) ||
    typicalKph <= 0 ||
    !Number.isFinite(lengthM) ||
    lengthM <= 0
  ) {
    return null;
  }
  const effectiveLive = Math.max(currentKph, DELAY_SPEED_FLOOR_KPH);
  const effectiveTypical = Math.max(typicalKph, DELAY_SPEED_FLOOR_KPH);
  const delayRateSecPerKm = Math.max(0, 3600 * (1 / effectiveLive - 1 / effectiveTypical));
  const projectedDelaySec = delayRateSecPerKm * (lengthM / 1000);
  return {
    typicalRatio: currentKph / typicalKph,
    delayRateSecPerKm,
    projectedDelaySec,
  };
}

export interface SpeedSample {
  /** ISO instant of the speed reading (`speed_observed_at`). */
  at: string;
  /** Fused measured speed in km/h. */
  kph: number;
  /** Reading digest for in-place same-timestamp correction detection. */
  digest?: string;
}

export interface TrendOptions {
  asOfMs: number;
  typicalKph?: number | null;
  freeFlowKph?: number | null;
  lastTrend?: CongestionTrend | null;
}

export interface TrendResult {
  trend: CongestionTrend | null;
  /** Robust Theil-Sen speed slope normalized to km/h per 15 minutes (positive = speeding up / improving). */
  rateKphPer15Min: number | null;
  /** Whether `freeFlowKph` supplied the deadband reference (tracked for field lineage). */
  usedFreeFlowForDeadband: boolean;
  /** Whether `typicalKph` supplied the deadband reference (tracked for field lineage). */
  usedTypicalForDeadband: boolean;
}

function medianOf(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Computes a cohort-safe, outlier-resistant congestion trend using the Theil-Sen
 * median pairwise slope normalized to a fixed 15-minute horizon.
 *
 * Requires at least `TREND_MIN_SAMPLES` (4) distinct speed timestamps spanning
 * at least `TREND_MIN_SPAN_MS` (10 min), preferring the last 30 min and
 * expanding up to 60 min (supporting 15-min flow feeds cleanly).
 */
export function computeCongestionTrend(
  samples: readonly SpeedSample[],
  opts: TrendOptions,
): TrendResult {
  const empty: TrendResult = {
    trend: null,
    rateKphPer15Min: null,
    usedFreeFlowForDeadband: false,
    usedTypicalForDeadband: false,
  };
  if (samples.length < TREND_MIN_SAMPLES) return empty;

  const parsed = samples
    .map((s) => ({ ms: Date.parse(s.at), kph: s.kph }))
    .filter(
      (p) =>
        Number.isFinite(p.ms) &&
        Number.isFinite(p.kph) &&
        p.kph >= 0 &&
        p.ms <= opts.asOfMs + FUTURE_CLOCK_TOLERANCE_MS &&
        opts.asOfMs - p.ms <= TREND_BUFFER_MAX_MS,
    )
    .sort((a, b) => a.ms - b.ms);

  if (parsed.length < TREND_MIN_SAMPLES) return empty;
  const newest = parsed.at(-1)!;
  if (opts.asOfMs - newest.ms > SPEED_FRESHNESS_MS) return empty;

  // Prefer the 30-min sub-window when it meets minimum sample & span requirements.
  const preferred = parsed.filter((p) => newest.ms - p.ms <= TREND_PREFERRED_WINDOW_MS);
  const active =
    preferred.length >= TREND_MIN_SAMPLES &&
    preferred.at(-1)!.ms - preferred[0]!.ms >= TREND_MIN_SPAN_MS
      ? preferred
      : parsed;

  const spanMs = active.at(-1)!.ms - active[0]!.ms;
  if (active.length < TREND_MIN_SAMPLES || spanMs < TREND_MIN_SPAN_MS) return empty;

  // Check for excessive internal gap that invalidates continuity.
  for (let i = 1; i < active.length; i++) {
    if (active[i]!.ms - active[i - 1]!.ms > MAX_READING_GAP_MS) {
      // Keep only the contiguous suffix after the gap.
      const suffix = active.slice(i);
      if (suffix.length < TREND_MIN_SAMPLES) return empty;
      return computeCongestionTrend(
        suffix.map((p) => ({ at: new Date(p.ms).toISOString(), kph: p.kph })),
        opts,
      );
    }
  }

  // Theil-Sen median pairwise slope (km/h per 15 minutes).
  const slopes: number[] = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const dtMs = active[j]!.ms - active[i]!.ms;
      if (dtMs <= 0) continue;
      slopes.push(((active[j]!.kph - active[i]!.kph) / dtMs) * (15 * 60_000));
    }
  }
  if (slopes.length === 0) return empty;
  const rate15 = medianOf(slopes);

  let refSpeed: number;
  let usedTypical = false;
  let usedFreeFlow = false;
  if (opts.typicalKph != null && Number.isFinite(opts.typicalKph) && opts.typicalKph > 0) {
    refSpeed = opts.typicalKph;
    usedTypical = true;
  } else if (
    opts.freeFlowKph != null &&
    Number.isFinite(opts.freeFlowKph) &&
    opts.freeFlowKph > 0
  ) {
    refSpeed = opts.freeFlowKph;
    usedFreeFlow = true;
  } else {
    refSpeed = medianOf(active.map((p) => p.kph));
  }

  const tauEnter = Math.max(4, 0.08 * refSpeed);
  const tauExit = 0.7 * tauEnter;
  const netDelta = active.at(-1)!.kph - active[0]!.kph;

  let trend: CongestionTrend;
  if (opts.lastTrend === "improving" && rate15 >= tauExit && netDelta > 0) {
    trend = "improving";
  } else if (opts.lastTrend === "worsening" && rate15 <= -tauExit && netDelta < 0) {
    trend = "worsening";
  } else if (rate15 >= tauEnter && netDelta > 0) {
    trend = "improving";
  } else if (rate15 <= -tauEnter && netDelta < 0) {
    trend = "worsening";
  } else {
    trend = "constant";
  }

  return {
    trend,
    rateKphPer15Min: rate15,
    usedFreeFlowForDeadband: usedFreeFlow,
    usedTypicalForDeadband: usedTypical,
  };
}

interface TierThresholds {
  minTypicalKph: number;
  enterRatio: number;
  exitRatio: number;
  minDropKph: number;
  minRateSecPerKm: number;
  rateModerateSecPerKm: number;
  rateMajorSecPerKm: number;
  rateEscalationMinLengthM: number;
  delayMinorSec: number;
  delayModerateSec: number;
  delayMajorSec: number;
  delaySevereSec: number;
}

const THRESHOLDS_BY_TIER: Record<RoadClassTier, TierThresholds> = {
  highway: {
    minTypicalKph: 15,
    enterRatio: 0.65,
    exitRatio: 0.75,
    minDropKph: 15,
    minRateSecPerKm: 45,
    rateModerateSecPerKm: 150,
    rateMajorSecPerKm: 300,
    rateEscalationMinLengthM: 250,
    delayMinorSec: 420,
    delayModerateSec: 900,
    delayMajorSec: 1800,
    delaySevereSec: 3600,
  },
  highway_link: {
    minTypicalKph: 15,
    enterRatio: 0.65,
    exitRatio: 0.75,
    minDropKph: 15,
    minRateSecPerKm: 45,
    rateModerateSecPerKm: 150,
    rateMajorSecPerKm: 300,
    rateEscalationMinLengthM: 250,
    delayMinorSec: 420,
    delayModerateSec: 900,
    delayMajorSec: 1800,
    delaySevereSec: 3600,
  },
  urban: {
    minTypicalKph: 10,
    enterRatio: 0.55,
    exitRatio: 0.65,
    minDropKph: 10,
    minRateSecPerKm: 75,
    rateModerateSecPerKm: 180,
    rateMajorSecPerKm: 360,
    rateEscalationMinLengthM: 150,
    delayMinorSec: 300,
    delayModerateSec: 600,
    delayMajorSec: 1200,
    delaySevereSec: 3600,
  },
};

const LEVEL_RANK: Record<IrregularityLevel, number> = {
  minor: 1,
  moderate: 2,
  major: 3,
  severe: 4,
};

export function maxIrregularityLevel(
  a: IrregularityLevel | null,
  b: IrregularityLevel | null,
): IrregularityLevel | null {
  if (a === null) return b;
  if (b === null) return a;
  return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;
}

export function irregularityLevelAtLeast(
  level: IrregularityLevel,
  minLevel: IrregularityLevel,
): boolean {
  return LEVEL_RANK[level] >= LEVEL_RANK[minLevel];
}

/**
 * Classifies single-segment anomaly severity for a confirmed active episode.
 * Rate/standstill escalation above `minor` requires `lengthM >= rateEscalationMinLengthM`
 * so tiny intersection slivers cannot escalate on negligible net delay.
 */
export function classifySegmentSeverity(
  tier: RoadClassTier,
  currentKph: number,
  lengthM: number,
  projectedDelaySec: number,
  delayRateSecPerKm: number,
): IrregularityLevel {
  const t = THRESHOLDS_BY_TIER[tier];
  let delayLevel: IrregularityLevel = "minor";
  if (projectedDelaySec > t.delaySevereSec) delayLevel = "severe";
  else if (projectedDelaySec > t.delayMajorSec) delayLevel = "major";
  else if (projectedDelaySec > t.delayModerateSec) delayLevel = "moderate";
  else if (projectedDelaySec > t.delayMinorSec) delayLevel = "minor";

  let rateLevel: IrregularityLevel = "minor";
  if (lengthM >= t.rateEscalationMinLengthM) {
    if (currentKph < STANDSTILL_KPH) rateLevel = "severe";
    else if (delayRateSecPerKm >= t.rateMajorSecPerKm) rateLevel = "major";
    else if (delayRateSecPerKm >= t.rateModerateSecPerKm) rateLevel = "moderate";
  }

  return maxIrregularityLevel(delayLevel, rateLevel) ?? "minor";
}

/**
 * Dedicated corridor severity classifier using strict Waze `>` net-delay boundaries
 * (7/15/30/60 min highway; 5/10/20/60 min urban). Active corridors below the first
 * net-delay boundary remain `'minor'`.
 */
export function classifyCorridorSeverity(
  tier: RoadClassTier,
  projectedDelaySec: number,
): IrregularityLevel {
  const t = THRESHOLDS_BY_TIER[tier];
  if (projectedDelaySec > t.delaySevereSec) return "severe";
  if (projectedDelaySec > t.delayMajorSec) return "major";
  if (projectedDelaySec > t.delayModerateSec) return "moderate";
  return "minor";
}

export interface PersistedAnomalyState {
  cohortKey: string;
  samples: SpeedSample[];
  state: AnomalyState;
  pendingCount: number;
  firstQualifyingAt: string | null;
  irregularitySince: string | null;
  lastTrend: CongestionTrend | null;
  lastSpeedAt: string;
}

export interface SegmentAnomalyInput {
  asOfMs: number;
  highway: string;
  lengthM: number;
  currentKph: number;
  speedObservedAt: string;
  cohortKey: string;
  readingDigest?: string;
  typicalKph: number | null;
  typicalP25Kph: number | null;
  freeFlowKph?: number | null;
}

export interface SegmentAnomalyStepResult {
  nextState: PersistedAnomalyState;
  stateChanged: boolean;
  typicalRatio: number | null;
  delayRateSecPerKm: number | null;
  projectedDelaySec: number | null;
  irregularityLevel: IrregularityLevel | null;
  irregularitySince: string | null;
  trend: TrendResult;
}

/**
 * Advances one segment's rolling trend buffer and anomaly state machine by one
 * measured speed observation. Handles cohort switches, staleness gaps, in-place
 * same-timestamp corrections, 2-reading persistence, standstill bypass (only
 * after valid anomaly evidence holds), and recovery hysteresis.
 */
export function advanceAnomalyState(
  prev: PersistedAnomalyState | null,
  input: SegmentAnomalyInput,
): SegmentAnomalyStepResult {
  const observedMs = Date.parse(input.speedObservedAt);
  const prevSpeedMs = prev ? Date.parse(prev.lastSpeedAt) : Number.NaN;
  const isFuture =
    !Number.isFinite(observedMs) || observedMs > input.asOfMs + FUTURE_CLOCK_TOLERANCE_MS;
  const isStale = !Number.isFinite(observedMs) || input.asOfMs - observedMs > SPEED_FRESHNESS_MS;

  const cohortChanged = prev !== null && prev.cohortKey !== input.cohortKey;
  const gapExceeded =
    prev !== null &&
    Number.isFinite(prevSpeedMs) &&
    Number.isFinite(observedMs) &&
    observedMs - prevSpeedMs > MAX_READING_GAP_MS;

  let samples: SpeedSample[];
  let state: AnomalyState;
  let pendingCount: number;
  let firstQualifyingAt: string | null;
  let irregularitySince: string | null;
  let lastTrend: CongestionTrend | null;
  let lastSpeedAt: string;
  let isNewTimestamp = false;
  let isOutOfOrder = false;
  let stateChanged = prev === null;

  if (prev === null || cohortChanged || gapExceeded) {
    const validReading = !isFuture && !isStale;
    samples = validReading
      ? [
          {
            at: input.speedObservedAt,
            kph: input.currentKph,
            ...(input.readingDigest ? { digest: input.readingDigest } : {}),
          },
        ]
      : [];
    state = "normal";
    pendingCount = 0;
    firstQualifyingAt = null;
    irregularitySince = null;
    lastTrend = null;
    // Never poison `lastSpeedAt` with a future or stale reading on reset, or
    // subsequent valid readings would be ignored as out-of-order.
    lastSpeedAt = validReading ? input.speedObservedAt : new Date(0).toISOString();
    isNewTimestamp = validReading;
    stateChanged = validReading || prev !== null;
  } else {
    samples = prev.samples.filter((s) => {
      const ms = Date.parse(s.at);
      return Number.isFinite(ms) && input.asOfMs - ms <= TREND_BUFFER_MAX_MS;
    });
    state = prev.state;
    pendingCount = prev.pendingCount;
    firstQualifyingAt = prev.firstQualifyingAt;
    irregularitySince = prev.irregularitySince;
    lastTrend = prev.lastTrend;
    lastSpeedAt = prev.lastSpeedAt;

    if (!isFuture && !isStale) {
      if (observedMs > prevSpeedMs) {
        samples.push({
          at: input.speedObservedAt,
          kph: input.currentKph,
          ...(input.readingDigest ? { digest: input.readingDigest } : {}),
        });
        if (samples.length > TREND_MAX_SAMPLES) {
          samples = samples.slice(samples.length - TREND_MAX_SAMPLES);
        }
        lastSpeedAt = input.speedObservedAt;
        isNewTimestamp = true;
        stateChanged = true;
      } else if (observedMs === prevSpeedMs) {
        const last = samples.at(-1);
        const corrected =
          last !== undefined &&
          (last.kph !== input.currentKph ||
            (input.readingDigest !== undefined && last.digest !== input.readingDigest));
        if (corrected) {
          samples = [
            ...samples.slice(0, -1),
            {
              at: input.speedObservedAt,
              kph: input.currentKph,
              ...(input.readingDigest ? { digest: input.readingDigest } : {}),
            },
          ];
          stateChanged = true;
        }
      } else if (observedMs < prevSpeedMs) {
        // Strictly out-of-order: ignore without mutating buffer or clearing active state.
        isOutOfOrder = true;
      }
    }
  }

  const tier = roadClassTierOf(input.highway);
  const t = THRESHOLDS_BY_TIER[tier];
  const hasValidBaseline =
    input.typicalKph !== null &&
    Number.isFinite(input.typicalKph) &&
    input.typicalKph >= t.minTypicalKph;

  const evalKph = isOutOfOrder ? (samples.at(-1)?.kph ?? input.currentKph) : input.currentKph;

  const delay =
    hasValidBaseline && !isFuture && !isStale
      ? computeNetDelay(evalKph, input.typicalKph!, input.lengthM)
      : null;

  const belowLowerTail =
    input.typicalP25Kph === null ||
    !Number.isFinite(input.typicalP25Kph) ||
    evalKph < input.typicalP25Kph;

  const meetsEntry =
    delay !== null &&
    delay.typicalRatio <= t.enterRatio &&
    input.typicalKph! - evalKph >= t.minDropKph &&
    delay.delayRateSecPerKm >= t.minRateSecPerKm &&
    belowLowerTail;

  const staysActive = delay !== null && delay.typicalRatio < t.exitRatio && belowLowerTail;

  if (!hasValidBaseline || isFuture || isStale) {
    if (state !== "normal" || pendingCount !== 0) stateChanged = true;
    state = "normal";
    pendingCount = 0;
    firstQualifyingAt = null;
    irregularitySince = null;
  } else if (isOutOfOrder) {
    // Preserve persisted state when a strictly older reading arrives late.
  } else if (state === "active") {
    if (!staysActive) {
      state = "normal";
      pendingCount = 0;
      firstQualifyingAt = null;
      irregularitySince = null;
      stateChanged = true;
    }
  } else if (meetsEntry) {
    if (evalKph < STANDSTILL_KPH) {
      // Standstill bypasses ONLY the second reading after valid anomaly evidence holds.
      state = "active";
      pendingCount = Math.max(pendingCount, 2);
      firstQualifyingAt = firstQualifyingAt ?? input.speedObservedAt;
      irregularitySince = firstQualifyingAt;
      stateChanged = true;
    } else if (state === "normal") {
      state = "pending";
      pendingCount = 1;
      firstQualifyingAt = input.speedObservedAt;
      irregularitySince = null;
      stateChanged = true;
    } else if (state === "pending" && isNewTimestamp) {
      pendingCount += 1;
      if (pendingCount >= 2) {
        state = "active";
        irregularitySince = firstQualifyingAt ?? input.speedObservedAt;
      }
      stateChanged = true;
    }
  } else if (state === "pending") {
    state = "normal";
    pendingCount = 0;
    firstQualifyingAt = null;
    irregularitySince = null;
    stateChanged = true;
  }

  const trend = computeCongestionTrend(samples, {
    asOfMs: input.asOfMs,
    typicalKph: hasValidBaseline ? input.typicalKph : null,
    freeFlowKph: input.freeFlowKph ?? null,
    lastTrend,
  });
  if (trend.trend !== lastTrend) {
    lastTrend = trend.trend;
    stateChanged = true;
  }

  const irregularityLevel =
    state === "active" && delay !== null
      ? classifySegmentSeverity(
          tier,
          evalKph,
          input.lengthM,
          delay.projectedDelaySec,
          delay.delayRateSecPerKm,
        )
      : null;

  return {
    nextState: {
      cohortKey: input.cohortKey,
      samples,
      state,
      pendingCount,
      firstQualifyingAt,
      irregularitySince,
      lastTrend,
      lastSpeedAt,
    },
    stateChanged,
    typicalRatio: delay?.typicalRatio ?? null,
    delayRateSecPerKm: delay?.delayRateSecPerKm ?? null,
    projectedDelaySec: delay?.projectedDelaySec ?? null,
    irregularityLevel,
    irregularitySince: state === "active" ? irregularitySince : null,
    trend,
  };
}

/**
 * Quantizes a typical speed to the nearest 5 km/h for low-churn canonical
 * `congestion@1.1` `details.typicalSpeed` so minor histogram shifts do not
 * churn `contentHash`, `situation_revision`, or `federation_outbox`.
 */
export function quantizeTypicalSpeedKph(kph: number): number {
  return Math.max(5, Math.round(kph / 5) * 5);
}
