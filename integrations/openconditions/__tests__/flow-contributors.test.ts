import { describe, expect, it } from "vitest";
import { featureCollectionToRoadFlowSegments } from "../src/backend/road-conditions/flow.js";
import { createLiveSources } from "../src/backend/sources.js";

const a = { sourceId: "parent-a", name: "Captured A", publisher: { name: "Original publisher" } };
const b = { sourceId: "los-b", name: "LOS B" };
/** A rated value is derived: OpenConditions fused the readings and rated them against its baseline. */
const derived = <T extends object>(credit: T) => ({ ...credit, modified: true as const });

const crowd = { sourceId: "crowd", name: "Contributors" };
const sources = createLiveSources();
sources.update([a, b].map(({ sourceId }) => ({ sourceId, url: `https://${sourceId}.example` })));
sources.updateCrowd(crowd);

function body(fields: unknown, los?: string) {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: [
            [6, 51],
            [6.1, 51.1],
          ],
        },
        properties: {
          segment_id: "segment:f",
          speed_ratio: 0.5,
          los,
          field_lineage_complete: { ratio: true, los: true },
          lineage_version: 1,
          field_contributors: fields,
        },
      },
    ],
  };
}

describe("OpenConditions captured flow contributors", () => {
  it("credits the rated values as derived, but not the graph segment they are drawn on", () => {
    const graph = { sourceId: "osm", name: "OpenStreetMap" };
    const [segment] = featureCollectionToRoadFlowSegments(
      body({ ratio: [a, crowd], geometry: [graph] }),
      "openconditions",
      sources,
    );
    expect(segment?.fieldContributors).toEqual({ ratio: [derived(a), crowd], geometry: [graph] });
  });
  it("keeps selected field receipts separately and copies them before caching", () => {
    const input = structuredClone(a);
    const [segment] = featureCollectionToRoadFlowSegments(
      body({ ratio: [input], los: [b], geometry: [] }, "queuing"),
      "openconditions",
      sources,
    );
    input.name = "Catalogue changed";
    expect(segment?.fieldContributors).toEqual({
      ratio: [derived(a)],
      los: [derived(b)],
      geometry: [],
    });
  });
  it("accepts MVT-compatible JSON and does not infer measurement feeds from rights dependencies", () => {
    const [segment] = featureCollectionToRoadFlowSegments(
      body(JSON.stringify({ ratio: [a], los: [] })),
      "openconditions",
      sources,
    );
    expect(segment?.fieldContributors).toEqual({ ratio: [derived(a)], los: [] });
    expect(featureCollectionToRoadFlowSegments(body(undefined), "openconditions", sources)).toEqual(
      [],
    );
    expect(
      featureCollectionToRoadFlowSegments(
        body({ ratio: [a], los: [] }, "queuing"),
        "openconditions",
        sources,
      ),
    ).toEqual([]);
  });
});
