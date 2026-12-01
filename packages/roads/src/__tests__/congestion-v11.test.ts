import { describe, expect, it } from "vitest";
import { enrichCongestionWithTypicals, enrichReadings, type FlowOutput } from "../index.js";

describe("congestion@1.1 same-source typical enrichment", () => {
  const feed = {
    id: "test-flow",
    domain: "roads" as const,
    format: "datex2",
    product: "flow" as const,
    tier: "authoritative" as const,
    operator: "Test DOT",
    license: "CC0-1.0",
    attribution: "Test DOT",
    restricted: false,
    cadenceSec: 300,
    freshnessWindowSec: 900,
  };

  function makeFlowOutput(speedKph: number): FlowOutput {
    const featureId = "oc:feature:test-flow:site-1";
    return {
      features: [],
      observations: [
        {
          id: "oc:observation:test-flow:site-1:speed",
          canonicalId: "oc:observation:test-flow:site-1:speed",
          kind: "observation",
          domain: "roads",
          property: "traffic.speed",
          subject: { kind: "feature", featureId },
          result: { type: "quantity", value: speedKph, unit: "km/h" },
          phenomenonTime: { instant: "2026-05-05T08:00:00.000Z" },
          location: { geometry: { type: "Point", coordinates: [11.5, 48.1] } },
          freshness: { fetchedAt: "2026-05-05T08:00:05.000Z" },
          provenance: { sourceId: "test-flow", upstream: [] },
        },
      ],
      situations: [],
    };
  }

  it("enriches derived congestion situations with quantized 5 km/h typicalSpeed, irregularityLevel, holidayAdjusted, and sorted deduplicated upstream", () => {
    const siteKey = "feature:oc:feature:test-flow:site-1";
    const baseOutput = enrichReadings(
      feed,
      makeFlowOutput(25),
      new Map([[siteKey, { freeFlowKph: 100, method: "derived" }]]),
    );
    expect(baseOutput.situations).toHaveLength(1);

    const enriched = enrichCongestionWithTypicals(
      baseOutput,
      new Map([
        [
          siteKey,
          {
            speedP50Kph: 92.4, // quantizes to 90 km/h
            speedP25Kph: 80,
            holidayAdjusted: true,
            upstream: [
              { publisher: "B Relay", license: "CC0-1.0" },
              { publisher: "A Relay", license: "CC0-1.0" },
              { publisher: "A Relay", license: "CC0-1.0" },
            ],
          },
        ],
      ]),
    );

    expect(enriched.situations).toHaveLength(1);
    const sit = enriched.situations[0]!;
    const details = sit["details"] as Record<string, unknown>;
    expect(details["typicalSpeed"]).toEqual({ value: 90, unit: "km/h" });
    expect(details["irregularityLevel"]).toBeDefined();
    expect(details["holidayAdjusted"]).toBe(true);

    const upstream = ((sit["provenance"] as Record<string, unknown>)["upstream"] ?? []) as Array<{
      publisher?: string;
    }>;
    // Deduplicated and deterministically sorted
    expect(upstream.map((u) => u.publisher)).toEqual(["A Relay", "B Relay"]);
  });

  it("does not churn typicalSpeed across minor histogram drift within a 5 km/h bucket", () => {
    const siteKey = "feature:oc:feature:test-flow:site-1";
    const baseOutput = enrichReadings(
      feed,
      makeFlowOutput(25),
      new Map([[siteKey, { freeFlowKph: 100, method: "derived" }]]),
    );

    const a = enrichCongestionWithTypicals(
      baseOutput,
      new Map([[siteKey, { speedP50Kph: 88.2, speedP25Kph: 75, holidayAdjusted: false }]]),
    );
    const b = enrichCongestionWithTypicals(
      baseOutput,
      new Map([[siteKey, { speedP50Kph: 91.8, speedP25Kph: 76, holidayAdjusted: false }]]),
    );
    expect((a.situations[0]!["details"] as Record<string, unknown>)["typicalSpeed"]).toEqual({
      value: 90,
      unit: "km/h",
    });
    expect(a.situations[0]!["details"]).toEqual(b.situations[0]!["details"]);

    // Boundary drift across raw p50=89 vs p50=91 (both quantize to 90) around a 0.50 ratio
    // must keep identical quantized irregularityLevel & details (zero churn!).
    const boundaryBase = enrichReadings(
      feed,
      makeFlowOutput(45),
      new Map([[siteKey, { freeFlowKph: 100, method: "derived" }]]),
    );
    const low = enrichCongestionWithTypicals(
      boundaryBase,
      new Map([[siteKey, { speedP50Kph: 89.2, speedP25Kph: 74.1, holidayAdjusted: false }]]),
    );
    const high = enrichCongestionWithTypicals(
      boundaryBase,
      new Map([[siteKey, { speedP50Kph: 91.2, speedP25Kph: 76.1, holidayAdjusted: false }]]),
    );
    expect(low.situations[0]!["details"]).toEqual(high.situations[0]!["details"]);

    // Minor live-speed jitter inside one 5 km/h bucket (44 vs 46 -> both 45 km/h)
    // must keep identical irregularityLevel so situation revisions do not churn.
    const liveLow = enrichCongestionWithTypicals(
      enrichReadings(
        feed,
        makeFlowOutput(44),
        new Map([[siteKey, { freeFlowKph: 100, method: "derived" }]]),
      ),
      new Map([[siteKey, { speedP50Kph: 90, speedP25Kph: 75, holidayAdjusted: false }]]),
    );
    const liveHigh = enrichCongestionWithTypicals(
      enrichReadings(
        feed,
        makeFlowOutput(46),
        new Map([[siteKey, { freeFlowKph: 100, method: "derived" }]]),
      ),
      new Map([[siteKey, { speedP50Kph: 90, speedP25Kph: 75, holidayAdjusted: false }]]),
    );
    expect(
      (liveLow.situations[0]!["details"] as Record<string, unknown>)["irregularityLevel"],
    ).toEqual((liveHigh.situations[0]!["details"] as Record<string, unknown>)["irregularityLevel"]);
  });
});
