import { describe, expect, it } from "vitest";
import { flowFeed, flows, NOW, value } from "./flow-fixtures.js";
import { roadsReaders } from "./helpers/readers.js";

describe("flow publication boundaries", () => {
  it.each([
    ["fintraffic-tms", '{"stations":[]}'],
    ["webtris", '{"Rows":[]}'],
    ["nyc-dot", "[]"],
    ["ohgo", '{"Results":[]}'],
    ["trafikverket-flow", '{"RESPONSE":{"RESULT":[{"TrafficFlow":[]}]}}'],
    ["digitraffic-traffic-measurement", '{"features":[]}'],
  ])("%s distinguishes an empty array from a broken or unrelated document", (format, empty) => {
    const feed = flowFeed("test-flow", format);
    expect(flows(feed, empty)).toEqual({ features: [], observations: [], situations: [] });
    for (const body of ["{}", "{", "null"]) {
      expect(() => flows(feed, body)).toThrow("hard parse failure");
    }
  });

  it("rejects a Trafikverket error among result sets", () => {
    const feed = flowFeed("test-flow", "trafikverket-flow");
    expect(() => flows(feed, '{"RESPONSE":{"RESULT":[{"TrafficFlow":[]},{"ERROR":{}}]}}')).toThrow(
      "hard parse failure",
    );
  });

  it("refuses the whole poll when either NYC DOT partition breaks", () => {
    const feed = flowFeed("test-flow", "nyc-dot");
    const poll = (...main: Buffer[]) =>
      roadsReaders["nyc-dot"]!.parse(
        feed,
        { main },
        { fetchedAt: NOW, cadenceSec: 60, reference: {} },
      );
    const valid = Buffer.from(
      '[{"link_id":"1","link_points":"40.7,-74 40.71,-74.01","speed":"25"}]',
    );
    const broken = Buffer.from("{");
    expect(poll(valid, Buffer.from("[]")).observations).toHaveLength(1);
    expect(() => poll(valid, broken)).toThrow("hard parse failure");
    expect(() => poll(broken, valid)).toThrow("hard parse failure");
  });

  const period =
    "<period><detector><detector_id>1</detector_id><lane><speed>50</speed><valid>Y</valid></lane></detector></period>";
  it.each([
    [
      "informo",
      "pms",
      "<pm><idelem>1</idelem><st_x>440000</st_x><st_y>4474000</st_y><nivelServicio>0</nivelServicio></pm>",
    ],
    [
      "fdt",
      "traffic_data",
      '<FDT_data lcd1="1" accuracy="90" lat="45" lng="7"><speedflow speed="50"/></FDT_data>',
    ],
    [
      "miv",
      "miv",
      '<meetpunt unieke_id="1"><meetdata klasse_id="2"><verkeersintensiteit>1</verkeersintensiteit><voertuigsnelheid_harmonisch>50</voertuigsnelheid_harmonisch></meetdata></meetpunt>',
    ],
    ["hk-td", "raw_speed_volume_list", period],
    ["hk-td", "periods", `<periods>${period}</periods>`],
  ])(
    "%s accepts empty %s and bare records but refuses an error document",
    (format, wrapper, bare) => {
      const feed = flowFeed("test-flow", format);
      const sites = new Map([
        ["1", { geometry: { type: "Point" as const, coordinates: [7, 52] } }],
      ]);
      expect(flows(feed, `<${wrapper}/>`, sites).observations).toEqual([]);
      expect(flows(feed, bare, sites).observations.length).toBeGreaterThan(0);
      expect(() => flows(feed, "<error/>", sites)).toThrow("hard parse failure");
    },
  );
});

describe("congestion from a measurement site", () => {
  it.each(["queuing", "stationary", "blocked"])(
    "preserves %s within the situation vocabulary",
    (status) => {
      const feed = flowFeed("test-flow", "geojson-flow", {
        flowMap: { idField: "id", statusField: "status" },
      });
      const out = flows(
        feed,
        JSON.stringify({
          type: "FeatureCollection",
          features: [
            { geometry: { type: "Point", coordinates: [7, 52] }, properties: { id: "a", status } },
          ],
        }),
      );
      expect(value(out, feed.id, "a", "traffic.los")).toBe(status);
      expect(out.situations[0]).toMatchObject({
        kind: "congestion",
        severity: { source: "derived", label: "moderate" },
        details: { los: status === "blocked" ? "unknown" : status },
      });
      expect(out.situations[0]?.["subtype"]).toBe(status === "blocked" ? undefined : status);
    },
  );
});
