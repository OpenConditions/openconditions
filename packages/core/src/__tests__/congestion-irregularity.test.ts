import { describe, expect, it } from "vitest";
import {
  advanceAnomalyState,
  classifyCorridorSeverity,
  classifySegmentSeverity,
  computeCongestionTrend,
  computeNetDelay,
  DELAY_SPEED_FLOOR_KPH,
  type PersistedAnomalyState,
  quantizeTypicalSpeedKph,
  roadClassTierOf,
  type SpeedSample,
} from "../congestion-irregularity.js";

describe("roadClassTierOf", () => {
  it("classifies motorway/trunk, links, and urban highways distinctly", () => {
    expect(roadClassTierOf("motorway")).toBe("highway");
    expect(roadClassTierOf("trunk")).toBe("highway");
    expect(roadClassTierOf("motorway_link")).toBe("highway_link");
    expect(roadClassTierOf("trunk_link")).toBe("highway_link");
    expect(roadClassTierOf("primary")).toBe("urban");
    expect(roadClassTierOf("secondary")).toBe("urban");
    expect(roadClassTierOf("residential")).toBe("urban");
  });
});

describe("computeNetDelay", () => {
  it("computes delay rate, projected delay, and typical ratio", () => {
    const res = computeNetDelay(45, 90, 2000);
    expect(res).not.toBeNull();
    expect(res!.typicalRatio).toBeCloseTo(0.5, 6);
    // 3600*(1/45 - 1/90) = 40 s/km => 80 s over 2 km
    expect(res!.delayRateSecPerKm).toBeCloseTo(40, 6);
    expect(res!.projectedDelaySec).toBeCloseTo(80, 6);
  });

  it("clamps standstill speed to DELAY_SPEED_FLOOR_KPH so travel time remains finite", () => {
    const res = computeNetDelay(0, 100, 1000);
    expect(res).not.toBeNull();
    expect(res!.typicalRatio).toBe(0);
    expect(res!.delayRateSecPerKm).toBeCloseTo(3600 * (1 / DELAY_SPEED_FLOOR_KPH - 1 / 100), 6);
    expect(Number.isFinite(res!.projectedDelaySec)).toBe(true);
  });

  it("clamps faster-than-typical speeds to zero delay", () => {
    const res = computeNetDelay(110, 90, 1500);
    expect(res).not.toBeNull();
    expect(res!.delayRateSecPerKm).toBe(0);
    expect(res!.projectedDelaySec).toBe(0);
    expect(res!.typicalRatio).toBeCloseTo(110 / 90, 6);
  });

  it("returns null for invalid inputs", () => {
    expect(computeNetDelay(-1, 80, 1000)).toBeNull();
    expect(computeNetDelay(40, 0, 1000)).toBeNull();
    expect(computeNetDelay(40, 80, 0)).toBeNull();
  });
});

describe("computeCongestionTrend", () => {
  const baseMs = Date.parse("2026-05-05T08:00:00Z");
  const sample = (offsetMin: number, kph: number): SpeedSample => ({
    at: new Date(baseMs + offsetMin * 60_000).toISOString(),
    kph,
  });

  it("returns null until at least 4 distinct readings span >= 10 minutes", () => {
    const three = [sample(0, 80), sample(5, 70), sample(10, 60)];
    expect(
      computeCongestionTrend(three, { asOfMs: baseMs + 10 * 60_000, typicalKph: 90 }).trend,
    ).toBeNull();

    const shortSpan = [sample(0, 80), sample(3, 75), sample(6, 70), sample(9, 65)];
    expect(
      computeCongestionTrend(shortSpan, { asOfMs: baseMs + 9 * 60_000, typicalKph: 90 }).trend,
    ).toBeNull();
  });

  it("detects worsening and improving trends using robust Theil-Sen rate per 15 min", () => {
    const dropping = [sample(0, 80), sample(5, 75), sample(10, 70), sample(15, 65)];
    const w = computeCongestionTrend(dropping, { asOfMs: baseMs + 15 * 60_000, typicalKph: 90 });
    expect(w.trend).toBe("worsening");
    expect(w.rateKphPer15Min!).toBeCloseTo(-15, 5);
    expect(w.usedTypicalForDeadband).toBe(true);

    const rising = [sample(0, 40), sample(5, 46), sample(10, 52), sample(15, 58)];
    const imp = computeCongestionTrend(rising, { asOfMs: baseMs + 15 * 60_000, typicalKph: 90 });
    expect(imp.trend).toBe("improving");
    expect(imp.rateKphPer15Min!).toBeCloseTo(18, 5);
  });

  it("ignores single-point outlier spikes (Theil-Sen robustness with k >= 4)", () => {
    const flatWithSpike = [
      sample(0, 60),
      sample(5, 60),
      sample(10, 25),
      sample(15, 60),
      sample(20, 60),
    ];
    const res = computeCongestionTrend(flatWithSpike, {
      asOfMs: baseMs + 20 * 60_000,
      typicalKph: 90,
    });
    expect(res.trend).toBe("constant");
  });

  it("applies direction-specific hysteresis so a mild deceleration stays worsening but does not flip from null/improving", () => {
    // typicalKph = 100 -> tauEnter = max(4, 8) = 8 km/h per 15 min; tauExit = 0.7 * 8 = 5.6 km/h per 15 min.
    // Rate of -6 km/h per 15 min lies in (5.6, 8): stays worsening, but is constant from null or improving.
    const mildDrop = [sample(0, 60), sample(5, 58), sample(10, 56), sample(15, 54)];
    const fromWorsening = computeCongestionTrend(mildDrop, {
      asOfMs: baseMs + 15 * 60_000,
      typicalKph: 100,
      lastTrend: "worsening",
    });
    expect(fromWorsening.trend).toBe("worsening");

    const fromNull = computeCongestionTrend(mildDrop, {
      asOfMs: baseMs + 15 * 60_000,
      typicalKph: 100,
      lastTrend: null,
    });
    expect(fromNull.trend).toBe("constant");

    const fromImproving = computeCongestionTrend(mildDrop, {
      asOfMs: baseMs + 15 * 60_000,
      typicalKph: 100,
      lastTrend: "improving",
    });
    expect(fromImproving.trend).toBe("constant");
  });

  it("truncates samples before a >20 min gap so trend only uses the contiguous suffix", () => {
    const withGap = [
      sample(0, 90),
      sample(5, 85),
      sample(10, 80),
      sample(35, 50),
      sample(40, 50),
      sample(45, 50),
    ];
    const res = computeCongestionTrend(withGap, { asOfMs: baseMs + 45 * 60_000, typicalKph: 90 });
    expect(res.trend).toBeNull();
  });

  it("supports 15-min feeds using the 60-min buffer when 30-min window has <4 readings", () => {
    const fifteenMinFeed = [sample(0, 90), sample(15, 80), sample(30, 70), sample(45, 60)];
    const res = computeCongestionTrend(fifteenMinFeed, {
      asOfMs: baseMs + 45 * 60_000,
      typicalKph: 100,
    });
    expect(res.trend).toBe("worsening");
  });
});

describe("classifySegmentSeverity & classifyCorridorSeverity", () => {
  it("gates rate/standstill escalation above minor on minimum segment length", () => {
    // 100m sliver at standstill with tiny net delay -> stays minor
    expect(classifySegmentSeverity("highway", 2, 100, 60, 1164)).toBe("minor");
    // 300m highway segment at standstill -> escalates to severe
    expect(classifySegmentSeverity("highway", 2, 300, 350, 1164)).toBe("severe");
    // Moderate by rate (>= 150 s/km on >= 250 m highway)
    expect(classifySegmentSeverity("highway", 20, 400, 70, 160)).toBe("moderate");
    // Major by net delay (> 1800 s on highway)
    expect(classifySegmentSeverity("highway", 40, 10000, 1900, 90)).toBe("major");
  });

  it("applies strict Waze > corridor net-delay boundaries (7/15/30/60 min highway; 5/10/20/60 min urban)", () => {
    // Highway: moderate > 900s, major > 1800s, severe > 3600s
    expect(classifyCorridorSeverity("highway", 900)).toBe("minor");
    expect(classifyCorridorSeverity("highway", 901)).toBe("moderate");
    expect(classifyCorridorSeverity("highway", 1800)).toBe("moderate");
    expect(classifyCorridorSeverity("highway", 1801)).toBe("major");
    expect(classifyCorridorSeverity("highway", 3600)).toBe("major");
    expect(classifyCorridorSeverity("highway", 3601)).toBe("severe");

    // Urban: moderate > 600s, major > 1200s, severe > 3600s
    expect(classifyCorridorSeverity("urban", 600)).toBe("minor");
    expect(classifyCorridorSeverity("urban", 601)).toBe("moderate");
    expect(classifyCorridorSeverity("urban", 1200)).toBe("moderate");
    expect(classifyCorridorSeverity("urban", 1201)).toBe("major");
    expect(classifyCorridorSeverity("urban", 3600)).toBe("major");
    expect(classifyCorridorSeverity("urban", 3601)).toBe("severe");
  });
});

describe("advanceAnomalyState", () => {
  const t0 = Date.parse("2026-05-05T08:00:00Z");
  const iso = (min: number) => new Date(t0 + min * 60_000).toISOString();

  it("requires 2 consecutive distinct-timestamp qualifying readings to confirm active", () => {
    const s1 = advanceAnomalyState(null, {
      asOfMs: t0,
      speedObservedAt: iso(0),
      cohortKey: "src-a|site-1",
      readingDigest: "d1",
      currentKph: 35,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(s1.nextState.state).toBe("pending");
    expect(s1.irregularityLevel).toBeNull();

    // Same timestamp again -> stays pending (does not double-count)
    const sDup = advanceAnomalyState(s1.nextState, {
      asOfMs: t0 + 60_000,
      speedObservedAt: iso(0),
      cohortKey: "src-a|site-1",
      readingDigest: "d1",
      currentKph: 35,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(sDup.nextState.state).toBe("pending");
    expect(sDup.stateChanged).toBe(false);

    // Second distinct reading -> confirms active
    const s2 = advanceAnomalyState(sDup.nextState, {
      asOfMs: t0 + 5 * 60_000,
      speedObservedAt: iso(5),
      cohortKey: "src-a|site-1",
      readingDigest: "d2",
      currentKph: 35,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(s2.nextState.state).toBe("active");
    expect(s2.irregularityLevel).not.toBeNull();
    expect(s2.irregularitySince).toBe(iso(0));
  });

  it("confirms standstill immediately ONLY when anomaly evidence is valid (not when typical is null)", () => {
    const noTypical = advanceAnomalyState(null, {
      asOfMs: t0,
      speedObservedAt: iso(0),
      cohortKey: "src-a|site-1",
      readingDigest: "d1",
      currentKph: 2,
      typicalKph: null,
      typicalP25Kph: null,
      freeFlowKph: 100,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(noTypical.nextState.state).toBe("normal");
    expect(noTypical.irregularityLevel).toBeNull();

    const withTypical = advanceAnomalyState(null, {
      asOfMs: t0,
      speedObservedAt: iso(0),
      cohortKey: "src-a|site-1",
      readingDigest: "d1",
      currentKph: 2,
      typicalKph: 90,
      typicalP25Kph: 75,
      freeFlowKph: 100,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(withTypical.nextState.state).toBe("active");
    expect(withTypical.irregularityLevel).toBe("severe");
  });

  it("resets state on cohort change and replaces in-place on same-timestamp digest change", () => {
    const active = advanceAnomalyState(null, {
      asOfMs: t0,
      speedObservedAt: iso(0),
      cohortKey: "src-a|site-1",
      readingDigest: "d1",
      currentKph: 2,
      typicalKph: 95,
      typicalP25Kph: 80,
      freeFlowKph: 100,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(active.nextState.state).toBe("active");

    const corrected = advanceAnomalyState(active.nextState, {
      asOfMs: t0 + 30_000,
      speedObservedAt: iso(0),
      cohortKey: "src-a|site-1",
      readingDigest: "d1-corrected",
      currentKph: 95,
      typicalKph: 95,
      typicalP25Kph: 80,
      freeFlowKph: 100,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(corrected.nextState.samples).toHaveLength(1);
    expect(corrected.nextState.samples[0]!.kph).toBe(95);
    expect(corrected.nextState.state).toBe("normal");

    const switched = advanceAnomalyState(active.nextState, {
      asOfMs: t0 + 5 * 60_000,
      speedObservedAt: iso(5),
      cohortKey: "src-b|site-2",
      readingDigest: "d2",
      currentKph: 35,
      typicalKph: 95,
      typicalP25Kph: 80,
      freeFlowKph: 100,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(switched.nextState.samples).toHaveLength(1);
    expect(switched.nextState.state).toBe("pending");
  });

  it("applies recovery hysteresis so an active highway anomaly stays active between 0.65 and 0.75", () => {
    const prev: PersistedAnomalyState | null = null;
    const active = advanceAnomalyState(prev, {
      asOfMs: t0,
      speedObservedAt: iso(0),
      cohortKey: "src-a|site-1",
      readingDigest: "d1",
      currentKph: 2,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    // Ratio 0.70 is above highway enterRatio (0.65) but below exitRatio (0.75) and below p25 (85)
    const mid = advanceAnomalyState(active.nextState, {
      asOfMs: t0 + 5 * 60_000,
      speedObservedAt: iso(5),
      cohortKey: "src-a|site-1",
      readingDigest: "d2",
      currentKph: 70,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(mid.nextState.state).toBe("active");
    expect(mid.irregularityLevel).toBe("minor");

    // Ratio 0.80 clears back to normal
    const recovered = advanceAnomalyState(mid.nextState, {
      asOfMs: t0 + 10 * 60_000,
      speedObservedAt: iso(10),
      cohortKey: "src-a|site-1",
      readingDigest: "d3",
      currentKph: 80,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(recovered.nextState.state).toBe("normal");
    expect(recovered.irregularityLevel).toBeNull();
  });

  it("ignores out-of-order older speed readings without clearing an active anomaly", () => {
    const s1 = advanceAnomalyState(null, {
      asOfMs: t0,
      speedObservedAt: iso(0),
      cohortKey: "src-a|site-1",
      readingDigest: "d1",
      currentKph: 30,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    const active = advanceAnomalyState(s1.nextState, {
      asOfMs: t0 + 5 * 60_000,
      speedObservedAt: iso(5),
      cohortKey: "src-a|site-1",
      readingDigest: "d2",
      currentKph: 25,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(active.nextState.state).toBe("active");
    expect(active.irregularityLevel).not.toBeNull();

    // Out-of-order older reading (iso(3) < iso(5)) with fast 95 km/h must NOT clear active state!
    const late = advanceAnomalyState(active.nextState, {
      asOfMs: t0 + 6 * 60_000,
      speedObservedAt: iso(3),
      cohortKey: "src-a|site-1",
      readingDigest: "d-late",
      currentKph: 95,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(late.stateChanged).toBe(false);
    expect(late.nextState).toEqual(active.nextState);
    expect(late.irregularityLevel).not.toBeNull();
    expect(late.irregularitySince).toBe(iso(0));
  });

  it("does not freeze the state machine when the first reading is future-dated", () => {
    // Bad clock reading 30 minutes in the future must not poison lastSpeedAt.
    const badFirst = advanceAnomalyState(null, {
      asOfMs: t0,
      speedObservedAt: iso(30),
      cohortKey: "src-a|site-1",
      readingDigest: "d-future",
      currentKph: 30,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(badFirst.stateChanged).toBe(false);
    expect(badFirst.nextState.samples).toHaveLength(0);

    // Subsequent valid readings at t0 and t0+5min must advance normally to active.
    const valid1 = advanceAnomalyState(badFirst.nextState, {
      asOfMs: t0 + 60_000,
      speedObservedAt: iso(1),
      cohortKey: "src-a|site-1",
      readingDigest: "d1",
      currentKph: 30,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(valid1.nextState.state).toBe("pending");
    const valid2 = advanceAnomalyState(valid1.nextState, {
      asOfMs: t0 + 6 * 60_000,
      speedObservedAt: iso(6),
      cohortKey: "src-a|site-1",
      readingDigest: "d2",
      currentKph: 25,
      typicalKph: 100,
      typicalP25Kph: 85,
      freeFlowKph: 110,
      lengthM: 1000,
      highway: "motorway",
    });
    expect(valid2.nextState.state).toBe("active");
    expect(valid2.irregularityLevel).not.toBeNull();
  });
});

describe("quantizeTypicalSpeedKph", () => {
  it("rounds to nearest 5 km/h with a 5 km/h floor", () => {
    expect(quantizeTypicalSpeedKph(87.4)).toBe(85);
    expect(quantizeTypicalSpeedKph(87.6)).toBe(90);
    expect(quantizeTypicalSpeedKph(2)).toBe(5);
  });
});
