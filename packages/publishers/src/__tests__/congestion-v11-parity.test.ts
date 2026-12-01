import { productionRegistry } from "@openconditions/model-registry";
import { describe, expect, it } from "vitest";
import {
  corridorsToGeoJSON,
  segmentsToGeoJSON,
  situationsToCifsJson,
  situationsToCifsXml,
  situationsToDatex,
  situationsToTraff,
} from "../index.js";

const registry = productionRegistry();

describe("congestion@1.1 exporter parity & corridor GeoJSON", () => {
  const baseCongestion: Record<string, unknown> = {
    id: "oc:situation:test:site-1:congestion",
    canonicalId: "oc:situation:test:site-1:congestion",
    schemaVersion: "congestion@1.0",
    domain: "roads",
    kind: "congestion",
    type: "congestion",
    subtype: "queuing",
    severity: "high",
    headline: [{ text: "Traffic congestion (site-1)", lang: "en" }],
    validity: { status: "active", start: "2026-05-05T08:00:00.000Z" },
    location: {
      geometry: {
        type: "LineString",
        coordinates: [
          [11.5, 48.1],
          [11.51, 48.1],
        ],
      },
      roads: [{ ref: "A9" }],
    },
    effects: [],
    details: {
      los: "queuing",
      freeFlowSource: "derived",
      derivedFrom: { class: "feature", id: "oc:feature:test:site-1" },
    },
    freshness: {
      fetchedAt: "2026-05-05T08:00:05.000Z",
      dataUpdatedAt: "2026-05-05T08:00:00.000Z",
    },
    provenance: {
      sourceId: "test",
      attribution: { provider: "Test DOT", license: "CC0-1.0" },
      upstream: [],
    },
    revision: 1,
  };

  const enrichedCongestion: Record<string, unknown> = {
    ...baseCongestion,
    schemaVersion: "congestion@1.1",
    details: {
      ...(baseCongestion["details"] as Record<string, unknown>),
      typicalSpeed: { value: 90, unit: "km/h" },
      irregularityLevel: "major",
      causeType: "unattributed",
      holidayAdjusted: false,
    },
  };

  it("preserves byte-for-byte parity across CIFS JSON, CIFS XML, TraFF, and DATEX II emitters", () => {
    const at = new Date("2026-05-05T08:05:00.000Z");

    const cifsJson10 = JSON.stringify(situationsToCifsJson([baseCongestion], at));
    const cifsJson11 = JSON.stringify(situationsToCifsJson([enrichedCongestion], at));
    expect(cifsJson11).toBe(cifsJson10);

    const cifsXml10 = situationsToCifsXml([baseCongestion], at);
    const cifsXml11 = situationsToCifsXml([enrichedCongestion], at);
    expect(cifsXml11).toBe(cifsXml10);

    const traff10 = situationsToTraff(registry, [baseCongestion], at);
    const traff11 = situationsToTraff(registry, [enrichedCongestion], at);
    expect(traff11).toBe(traff10);

    const datex10 = situationsToDatex([baseCongestion], at);
    const datex11 = situationsToDatex([enrichedCongestion], at);
    expect(datex11).toBe(datex10);
  });

  it("emits additive anomaly properties on segmentsToGeoJSON and projects corridorsToGeoJSON", () => {
    const segFc = segmentsToGeoJSON([
      {
        segmentId: "100:f",
        dir: "f",
        highway: "motorway",
        ref: "A9",
        geojson: JSON.stringify({
          type: "LineString",
          coordinates: [
            [11.5, 48.1],
            [11.51, 48.1],
          ],
        }),
        currentKph: 30,
        freeFlowKph: 110,
        speedRatio: 30 / 110,
        los: "queuing",
        confidence: "measured",
        observedAt: "2026-05-05T08:00:00.000Z",
        typicalKph: 95,
        typicalRatio: 30 / 95,
        projectedDelaySec: 82.1,
        delayRateSecPerKm: 82.1,
        holidayAdjusted: false,
        congestionTrend: "worsening",
        irregularityLevel: "minor",
        irregularityCause: "closure_associated",
        irregularitySince: "2026-05-05T07:50:00.000Z",
        corridorId: "public:102:f",
      },
    ]);
    const props = (segFc.features[0] as { properties: Record<string, unknown> }).properties;
    expect(props["typical_kph"]).toBe(95);
    expect(props["congestion_trend"]).toBe("worsening");
    expect(props["irregularity_level"]).toBe("minor");
    expect(props["irregularity_cause"]).toBe("closure_associated");
    expect(props["corridor_id"]).toBe("public:102:f");

    const corFc = corridorsToGeoJSON([
      {
        corridorId: "public:102:f",
        headSegmentId: "102:f",
        segmentIds: ["100:f", "101:f", "102:f"],
        activeSegmentIds: ["100:f", "102:f"],
        segmentCount: 3,
        geojson: JSON.stringify({
          type: "LineString",
          coordinates: [
            [11.5, 48.1],
            [11.51, 48.1],
            [11.52, 48.1],
          ],
        }),
        highway: "motorway",
        ref: "A9",
        roadClassTier: "highway",
        lengthM: 2400,
        currentKph: 28,
        typicalKph: 95,
        typicalRatio: 28 / 95,
        projectedDelaySec: 950,
        delayRateSecPerKm: 475,
        congestionTrend: "worsening",
        irregularityLevel: "moderate",
        irregularityCause: "closure_associated",
        holidayAdjusted: false,
        detectedAt: "2026-05-05T07:50:00.000Z",
        validUntil: "2026-05-05T09:05:00.000Z",
      },
    ]);
    expect(corFc.features).toHaveLength(1);
    const cProps = (corFc.features[0] as { properties: Record<string, unknown> }).properties;
    expect(cProps["corridor_id"]).toBe("public:102:f");
    expect(cProps["segment_count"]).toBe(3);
    expect(cProps["irregularity_level"]).toBe("moderate");
    expect(cProps["irregularity_cause"]).toBe("closure_associated");
  });
});
