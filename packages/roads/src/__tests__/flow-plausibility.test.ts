import { __resetSkips, drainSkipped } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, it } from "vitest";
import { parseHkDetectors } from "../hk.js";
import { parseMivConfig } from "../miv.js";
import { parseFintrafficStations } from "../stations-fintraffic.js";
import { parseWebtrisSites } from "../stations-webtris.js";
import { flowFeed, flows, readings, text, value } from "./flow-fixtures.js";
import { parsePredefinedLocations } from "./reference-documents.js";

/** No vehicle drives 999 km/h (or mph), whatever a detector, a lane or a class of it says. */

beforeEach(() => __resetSkips());

const SPEEDS = new Set(["traffic.speed", "traffic.vehicle_class_speed"]);

const formats: [
  format: string,
  feed: string,
  fixture: string,
  speed: RegExp,
  sites?: () => unknown,
][] = [
  ["nyc-dot", "us-nyc-dot-flow", "flow/nyc-dot.json", /("speed": ")[\d.]+/g],
  ["ohgo", "us-oh-ohgo-flow", "flow/ohgo.json", /(AvgSpeed": )[\d.]+/g],
  ["bonn", "de-nw-bonn-flow", "flow/bonn.json", /("geschwindigkeit": )[\d.]+/g],
  [
    "geojson-flow",
    "fr-rennesmetropole-flow",
    "flow/geojson-flow.json",
    /("(?:averagevehiclespeed|vitesse_maxi)": )[\d.]+/g,
  ],
  [
    "trafikverket-flow",
    "se-trafikverket-flow",
    "flow/trafikverket-flow.json",
    /("AverageVehicleSpeed": )[\d.]+/g,
  ],
  [
    "lta-speedbands",
    "sg-lta-flow",
    "flow/lta-speedbands.json",
    /("M(?:in|ax)imumSpeed": ")[\d.]+/g,
  ],
  ["fdt", "it-turin-flow", "flow/fdt.xml", /( speed=")[\d.]+/g],
  [
    "fintraffic-tms",
    "fi-fintraffic-flow",
    "flow/fintraffic-tms.json",
    /("unit": "km\/h",\s+"value": )[\d.]+/g,
    () => parseFintrafficStations(text("flow/fintraffic-stations.json")),
  ],
  [
    "webtris",
    "xx-webtris-flow",
    "flow/webtris.json",
    /("Avg mph": ")[\d.]+/g,
    () => parseWebtrisSites(text("flow/webtris-sites.json")),
  ],
  [
    "hk-td",
    "hk-td-flow",
    "flow/hk-td.xml",
    /(<speed>)[\d.]+/g,
    () => parseHkDetectors(text("flow/hk-detectors.csv")),
  ],
  [
    "miv",
    "be-miv-flow",
    "flow/miv.xml",
    /(<voertuigsnelheid_harmonisch>)[\d.]+/g,
    () => parseMivConfig(text("flow/miv-config.xml")),
  ],
  [
    "datex2-elaborated",
    "de-nw-autobahn-flow",
    "autobahn-bab-nrw/data.xml",
    /(<speed>)[\d.]+/g,
    () => parsePredefinedLocations(text("autobahn-bab-nrw/verortung.xml")),
  ],
];

describe("a speed nobody drives", () => {
  it.each(formats)("is no reading of %s", (format, id, path, speed, sites) => {
    const feed = flowFeed(id, format);
    const read = (body: string) =>
      flows(feed, body, sites?.() as Parameters<typeof flows>[2]).observations.filter((o) =>
        SPEEDS.has(String(o["property"])),
      );
    const fixture = text(path);
    expect(read(fixture).length, "the fixture's own speeds").toBeGreaterThan(0);
    const absurd = fixture.replace(speed, "$1999");
    expect(absurd).not.toBe(fixture);
    expect(read(absurd)).toEqual([]);
  });

  it("takes the level of service with it where that was computed from it", () => {
    const feed = flowFeed("us-oh-ohgo-flow");
    const body = (current: number, normal: number) =>
      JSON.stringify({
        Results: [
          {
            Id: "d",
            Latitude: 40,
            Longitude: -83,
            CurrentAvgSpeed: current,
            NormalAvgSpeed: normal,
          },
        ],
      });
    expect(flows(feed, body(10, 65)).situations).toHaveLength(1);
    expect(flows(feed, body(10, 999)).situations).toEqual([]);
    const [speed] = flows(feed, body(10, 999)).observations;
    expect(speed).toMatchObject({ property: "traffic.speed" });
    expect(speed).not.toHaveProperty("baseline");
  });

  it("is counted where the record says nothing else", () => {
    const feed = flowFeed("us-nyc-dot-flow");
    const links = [30, 999].map((speed, i) => ({
      link_id: i,
      speed,
      link_points: "40.7,-74 40.8,-74",
    }));
    expect(flows(feed, JSON.stringify(links)).features).toHaveLength(1);
    expect(drainSkipped(feed.id)).toEqual({ malformed: 1 });
  });
});

describe("LTA's open-ended top speed band", () => {
  const feed = flowFeed("sg-lta-flow");
  const at = { StartLon: "103.85", StartLat: "1.32", EndLon: "103.86", EndLat: "1.33" };
  const speedOf = (MinimumSpeed: string, MaximumSpeed: string) => {
    const link = { LinkID: "1", SpeedBand: 8, MinimumSpeed, MaximumSpeed, ...at };
    const out = flows(feed, JSON.stringify({ value: [link] }));
    return readings(out, feed.id, "1", "traffic.speed").length === 0
      ? undefined
      : value(out, feed.id, "1", "traffic.speed");
  };

  it("is read as its lower bound, however the open end is written", () => {
    expect(speedOf("70", "999")).toBe(70);
    expect(speedOf("70", "")).toBe(70);
    expect(speedOf("60", "69")).toBe(64.5);
    expect(speedOf("0", "9")).toBe(4.5);
    expect(speedOf("999", "999")).toBeUndefined();
  });
});
