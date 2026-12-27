import { describe, expect, it } from "vitest";
import { flowFeed, flows, readings, site, siteIds, text, value } from "./flow-fixtures.js";

const FEED = "se-trafikverket-flow";
const feed = flowFeed(FEED);

const payload = text("flow/trafikverket-flow.json");

describe("Trafikverket TrafficFlow", () => {
  it("places the site at the inline WGS84 point with its km/h speed and flow rate", () => {
    const out = flows(feed, payload);
    expect((site(out, FEED, "TMS-1")!["location"] as { geometry: unknown }).geometry).toEqual({
      type: "Point",
      coordinates: [18.06, 59.33],
    });
    expect(value(out, FEED, "TMS-1", "traffic.speed")).toBe(92);
    expect(value(out, FEED, "TMS-1", "traffic.volume")).toBe(800);
    expect(readings(out, FEED, "TMS-1", "traffic.los")).toEqual([]);
    expect(out.situations).toEqual([]);
  });

  it("skips records with neither a usable speed nor a flow rate, or without geometry", () => {
    expect(siteIds(flows(feed, payload), FEED)).toEqual(["TMS-1", "TMS-3"]);
  });

  it("refuses unreadable JSON as a hard parse failure", () => {
    expect(() => flows(feed, "x")).toThrow("hard parse failure");
  });
});
