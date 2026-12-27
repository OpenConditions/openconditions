import { readFileSync } from "node:fs";
import { join } from "node:path";
import { __resetSkips, drainSkipped } from "@openconditions/ingest-framework";
import { buildRegistry, kernelModule } from "@openconditions/model";
import { roadsModule, WZDX } from "@openconditions/model-roads";
import { describe, expect, it } from "vitest";
import { situationDrafts } from "../situation/assemble.js";
import { parseWzdx } from "../wzdx.js";

const registry = buildRegistry([kernelModule, roadsModule]);

const FIXTURE_PATH = join(import.meta.dirname, "fixtures/wzdx/feed.json");

const WZDX_SOURCE = {
  id: "test-dot",
  attribution: "TestDOT",
  country: "US",
  license: "CC0-1.0",
  licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
} as const;

describe("parseWzdx — WZDx v4.2 fixture", () => {
  it("parses at least one RoadEvent with a GeoJSON geometry", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    expect(events.length).toBeGreaterThan(0);
    expect(events[0]!.geometry).toBeDefined();
    expect(events[0]!.geometry.type).toMatch(
      /^(Point|LineString|Polygon|MultiPoint|MultiLineString|MultiPolygon)$/,
    );
  });

  it("emits sourceFormat:'wzdx' and domain:'roads' on every event", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    expect(events.every((ev) => ev.sourceFormat === "wzdx")).toBe(true);
    expect(events.every((ev) => ev.domain === "roads")).toBe(true);
  });

  it("returns [] without throwing when a feed returns HTML instead of JSON", () => {
    expect(parseWzdx("<!DOCTYPE html><html><body>Forbidden</body></html>", WZDX_SOURCE)).toEqual(
      [],
    );
    expect(parseWzdx("  \n  <html></html>", WZDX_SOURCE)).toEqual([]);
  });

  it("returns [] without throwing on malformed JSON", () => {
    expect(parseWzdx("{not json", WZDX_SOURCE)).toEqual([]);
  });

  it("maps work-zone features to type:'roadworks' with isPlanned:true", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    const workzone = events.find((ev) => ev.subtype === "work-zone");
    expect(workzone).toBeDefined();
    expect(workzone!.type).toBe("roadworks");
    expect(workzone!.isPlanned).toBe(true);
  });

  it("maps detour features to type:'detour' with isPlanned:false", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    const detour = events.find((ev) => ev.subtype === "detour");
    expect(detour).toBeDefined();
    expect(detour!.type).toBe("detour");
    expect(detour!.isPlanned).toBe(false);
  });

  it("sets severitySource:'derived' on every event", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    expect(events.every((ev) => ev.severitySource === "derived")).toBe(true);
  });

  it("derives higher severity for all-lanes-closed vs all-lanes-open", () => {
    const severityRank = (s: string) => {
      switch (s) {
        case "critical":
          return 4;
        case "high":
          return 3;
        case "medium":
          return 2;
        case "low":
          return 1;
        default:
          return 0;
      }
    };

    const makeFeed = (id: string, vehicleImpact: string, lng: number) => ({
      type: "FeatureCollection",
      features: [
        {
          id,
          type: "Feature",
          properties: {
            core_details: { event_type: "work-zone", road_names: ["I-80"] },
            vehicle_impact: vehicleImpact,
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [lng, 41.0],
              [lng + 0.01, 41.01],
            ],
          },
        },
      ],
    });

    const [closedEv] = parseWzdx(makeFeed("closed", "all-lanes-closed", -93.0), WZDX_SOURCE);
    const [openEv] = parseWzdx(makeFeed("open", "all-lanes-open", -94.0), WZDX_SOURCE);

    expect(closedEv).toBeDefined();
    expect(openEv).toBeDefined();
    expect(severityRank(closedEv!.severity)).toBeGreaterThan(severityRank(openEv!.severity));
  });

  it("populates lanesAffected from lanes[] array", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    const withLanes = events.find(
      (ev) => ev.lanesAffected?.lanes && ev.lanesAffected.lanes.length > 0,
    );
    expect(withLanes).toBeDefined();
    expect(withLanes!.lanesAffected!.lanes!.length).toBeGreaterThan(0);
    expect(withLanes!.lanesAffected!.lanes![0]).toMatchObject({
      index: expect.any(Number),
      status: expect.stringMatching(/^(open|closed|alternating)$/),
    });
  });

  it("counts closed and total lanes from lanes[] data", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    const withLanes = events.find(
      (ev) => ev.lanesAffected?.lanes && ev.lanesAffected.lanes.length > 0,
    );
    expect(withLanes).toBeDefined();
    expect(withLanes!.lanesAffected!.total).toBeGreaterThan(0);
    expect(withLanes!.lanesAffected!.closed).toBeGreaterThanOrEqual(0);
  });

  it("maps road_names and direction into roads[] RoadRef array", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    const withRoads = events.find((ev) => ev.roads.length > 0);
    expect(withRoads).toBeDefined();
    expect(withRoads!.roads[0]!.name).toBeDefined();
    expect(withRoads!.roads[0]!.name!.length).toBeGreaterThan(0);
  });

  it("extracts validFrom and validTo from start_date / end_date", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    const withDates = events.find((ev) => ev.validFrom != null && ev.validTo != null);
    expect(withDates).toBeDefined();
    expect(withDates!.validFrom).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(withDates!.validTo).toMatch(/^\d{4}-\d{2}-\d{2}/);
  });

  it("prefixes event id with source id", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    expect(events.every((ev) => ev.id.startsWith("test-dot:"))).toBe(true);
  });

  it("sets kind:'event' and isStale:false on every event", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    expect(events.every((ev) => ev.kind === "event")).toBe(true);
    expect(events.every((ev) => ev.isStale === false)).toBe(true);
  });

  it("carries license from the source descriptor via origin", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    for (const ev of events) {
      expect(ev.origin.kind).toBe("feed");
      if (ev.origin.kind === "feed") {
        expect(ev.origin.attribution.license).toBe("CC0-1.0");
      }
    }
  });

  it("accepts a pre-parsed object as well as a JSON string", () => {
    const obj = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
    const events = parseWzdx(obj, WZDX_SOURCE);
    expect(events.length).toBeGreaterThan(0);
  });

  it("skips features with no geometry and does not throw", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "no-geo",
          type: "Feature",
          properties: {
            core_details: {
              event_type: "work-zone",
              road_names: ["I-80"],
              direction: "northbound",
            },
            vehicle_impact: "some-lanes-closed",
            start_date: "2024-01-01T00:00:00Z",
          },
          geometry: null,
        },
        {
          id: "has-geo",
          type: "Feature",
          properties: {
            core_details: {
              event_type: "work-zone",
              road_names: ["I-90"],
              direction: "eastbound",
            },
            vehicle_impact: "all-lanes-closed",
            start_date: "2024-01-01T00:00:00Z",
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [-93.0, 41.0],
              [-93.1, 41.1],
            ],
          },
        },
      ],
    };

    const events = parseWzdx(feed, WZDX_SOURCE);
    expect(events.length).toBe(1);
    expect(events[0]!.id).toContain("has-geo");
  });

  it("never throws on empty features array", () => {
    expect(() => parseWzdx({ type: "FeatureCollection", features: [] }, WZDX_SOURCE)).not.toThrow();
    expect(parseWzdx({ type: "FeatureCollection", features: [] }, WZDX_SOURCE)).toEqual([]);
  });

  it("never throws on invalid JSON string", () => {
    expect(() => parseWzdx("not-valid-json", WZDX_SOURCE)).not.toThrow();
    expect(parseWzdx("not-valid-json", WZDX_SOURCE)).toEqual([]);
  });

  it("derives 'high' severity for all-lanes-closed vehicle impact", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "closed-test",
          type: "Feature",
          properties: {
            core_details: { event_type: "work-zone", road_names: ["US-1"] },
            vehicle_impact: "all-lanes-closed",
          },
          geometry: { type: "Point", coordinates: [-80.0, 25.0] },
        },
      ],
    };
    const events = parseWzdx(feed, WZDX_SOURCE);
    expect(events[0]!.severity).toBe("high");
  });

  it("derives 'unknown' severity for all-lanes-open vehicle impact", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "open-test",
          type: "Feature",
          properties: {
            core_details: { event_type: "work-zone", road_names: ["US-1"] },
            vehicle_impact: "all-lanes-open",
          },
          geometry: { type: "Point", coordinates: [-80.0, 25.0] },
        },
      ],
    };
    const events = parseWzdx(feed, WZDX_SOURCE);
    expect(events[0]!.severity).toBe("unknown");
  });
});

describe("parseWzdx — coarse type", () => {
  const parse = (event_type: string) =>
    parseWzdx(
      {
        type: "FeatureCollection",
        features: [
          {
            id: "t",
            type: "Feature",
            properties: { core_details: { event_type, road_names: ["US-1"] } },
            geometry: { type: "Point", coordinates: [-80.0, 25.0] },
          },
        ],
      },
      WZDX_SOURCE,
    )[0]!;

  it("reads a work zone's coarse type from its classification", () => {
    expect(parse("work-zone")).toMatchObject({
      type: "roadworks",
      category: "planned",
      isPlanned: true,
    });
  });

  it("keeps a detour road event a detour", () => {
    expect(parse("detour")).toMatchObject({
      type: "detour",
      category: "conditions",
      isPlanned: false,
    });
  });

  it("leaves out a feature whose event type is not a WZDx road event type", () => {
    __resetSkips();
    expect(parse("unknown-event-type")).toBeUndefined();
    expect(drainSkipped(WZDX_SOURCE.id)).toEqual({ unknown_type: 1 });
  });
});

describe("parseWzdx — extended fields", () => {
  it("maps speed limit, restrictions, milepost/cross-street, related events, and raw", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "f1",
          type: "Feature",
          geometry: {
            type: "LineString",
            coordinates: [
              [-100, 40],
              [-100.1, 40.1],
            ],
          },
          properties: {
            core_details: {
              event_type: "work-zone",
              road_names: ["I-5"],
              direction: "northbound",
              related_road_events: [{ id: "evt-2", type: "work-zone" }],
            },
            reduced_speed_limit_kph: 50,
            restrictions: [{ type: "reduced-width", value: 3, unit: "meters" }],
            beginning_milepost: 10,
            ending_milepost: 12,
            beginning_cross_street: "Main St",
            ending_cross_street: "Oak Ave",
            start_date: "2026-01-01T00:00:00Z",
          },
        },
      ],
    };
    const [ev] = parseWzdx(JSON.stringify(feed), WZDX_SOURCE);
    expect(ev!.speedLimitKph).toBe(50);
    expect(ev!.restrictions).toEqual([{ type: "reduced-width", value: 3, unit: "meters" }]);
    expect(ev!.roads[0]!.milepostFrom).toBe(10);
    expect(ev!.roads[0]!.milepostTo).toBe(12);
    expect(ev!.roads[0]!.from).toBe("Main St");
    expect(ev!.roads[0]!.to).toBe("Oak Ave");
    expect(ev!.relatedIds).toEqual(["evt-2"]);
    expect(ev!.sourceRaw?.["reduced_speed_limit_kph"]).toBe(50);
  });
});

describe("parseWzdx — relatedEvents (relationship type)", () => {
  it("maps related_road_events[] into relatedEvents with type, named as the parser names events", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    const detour = events.find((ev) => ev.subtype === "detour");
    expect(detour).toBeDefined();
    // Neither is in the feed, so each is taken to be of the detour's own data source.
    expect(detour!.relatedEvents).toEqual([
      { id: "1:a15f7570-b7e6-4367-8ad9-3a462eea65dd", type: "related-work-zone" },
      { id: "1:4d151e7d-11d8-4b99-a192-51e189da0de7", type: "next-in-sequence" },
    ]);
  });

  it("keeps the bare relatedIds alongside relatedEvents", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    const detour = events.find((ev) => ev.subtype === "detour");
    expect(detour).toBeDefined();
    expect(detour!.relatedIds).toEqual([
      "1:a15f7570-b7e6-4367-8ad9-3a462eea65dd",
      "1:4d151e7d-11d8-4b99-a192-51e189da0de7",
    ]);
  });

  it("names a related road event of the feed by its own data source, so its relation resolves", () => {
    const feature = (id: string, ds: string, core: Record<string, unknown> = {}) => ({
      id,
      type: "Feature",
      geometry: { type: "Point", coordinates: [-100, 40] },
      properties: {
        core_details: { event_type: "work-zone", data_source_id: ds, road_names: ["I-5"], ...core },
      },
    });
    const events = parseWzdx(
      {
        type: "FeatureCollection",
        features: [
          feature("a", "ds1", { related_road_events: [{ id: "b", type: "related-work-zone" }] }),
          feature("b", "ds2"),
        ],
      },
      WZDX_SOURCE,
    );
    expect(events[0]!.relatedEvents).toEqual([{ id: "ds2:b", type: "related-work-zone" }]);
    const [draft] = situationDrafts(events, { source: WZDX_SOURCE });
    expect(draft!["relations"]).toEqual([
      {
        ref: { class: "situation", id: `oc:situation:${WZDX_SOURCE.id}:ds2:b` },
        relation: "related_work_zone",
      },
    ]);
    expect(events.map((e) => e.id)).toContain(`${WZDX_SOURCE.id}:ds2:b`);
  });

  it("includes entries with an id but no relationship type", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "f1",
          type: "Feature",
          geometry: { type: "Point", coordinates: [-100, 40] },
          properties: {
            core_details: {
              event_type: "work-zone",
              road_names: ["I-5"],
              related_road_events: [{ id: "evt-2" }, { id: "evt-3", type: "first-occurrence" }],
            },
          },
        },
      ],
    };
    const [ev] = parseWzdx(JSON.stringify(feed), WZDX_SOURCE);
    expect(ev!.relatedEvents).toEqual([{ id: "evt-2" }, { id: "evt-3", type: "first-occurrence" }]);
  });

  describe("4.0's deprecated relationship", () => {
    const feature = (id: string, eventType: string, relationship: Record<string, unknown>) => ({
      id,
      type: "Feature",
      geometry: {
        type: "LineString",
        coordinates: [
          [-100, 40],
          [-100.01, 40.01],
        ],
      },
      properties: {
        core_details: {
          event_type: eventType,
          data_source_id: "1",
          road_names: ["I-35"],
          direction: "northbound",
          relationship,
        },
        vehicle_impact: "some-lanes-closed",
      },
    });
    const parse = (...features: unknown[]) =>
      parseWzdx(
        { type: "FeatureCollection", road_event_feed_info: { version: "4.0" }, features },
        WZDX_SOURCE,
      );

    it("does not relate a road event to itself, as 4.0's first road event names itself first", () => {
      const [first] = parse(
        feature("a", "work-zone", { first: ["a"], next: ["b"] }),
        feature("b", "work-zone", { first: ["a"] }),
      );
      expect(first!.relatedEvents).toEqual([{ id: "1:b", type: "next-in-sequence" }]);
      expect(first!.relatedIds).toEqual(["1:b"]);
    });

    it("reads the work zone's detour children and the detour's work zone parent, so the detour joins it", () => {
      const events = parse(
        feature("wz", "work-zone", { children: ["d1", "equipment-7"] }),
        feature("d1", "detour", { parents: ["wz", "project-1"] }),
      );
      expect(events.map((e) => e.relatedEvents)).toEqual([
        [{ id: "1:d1", type: "related-detour" }],
        [{ id: "1:wz", type: "related-work-zone" }],
      ]);
      const drafts = situationDrafts(events, { source: WZDX_SOURCE });
      expect(drafts.map((d) => d["id"])).toEqual([`oc:situation:${WZDX_SOURCE.id}:1:wz`]);
      expect((drafts[0]!["effects"] as { id: string }[]).map((e) => e.id)).toContain("1:d1/detour");
    });

    it("relates other road events a hierarchy names without a type, and ignores ids outside the feed", () => {
      const [parent] = parse(
        feature("p", "work-zone", { children: ["c", "phase-2"] }),
        feature("c", "work-zone", {}),
      );
      expect(parent!.relatedEvents).toEqual([{ id: "1:c" }]);
    });
  });

  it("leaves relatedEvents unset when there are no related_road_events", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "f1",
          type: "Feature",
          geometry: { type: "Point", coordinates: [-100, 40] },
          properties: {
            core_details: { event_type: "work-zone", road_names: ["I-5"] },
          },
        },
      ],
    };
    const [ev] = parseWzdx(JSON.stringify(feed), WZDX_SOURCE);
    expect(ev!.relatedEvents).toBeUndefined();
  });
});

describe("parseWzdx — confidence from date verification", () => {
  it("sets confidence:'observed' when is_start_date_verified is true", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseWzdx(json, WZDX_SOURCE);

    const detour = events.find((ev) => ev.subtype === "detour");
    expect(detour).toBeDefined();
    expect(detour!.confidence).toBe("observed");
  });

  it("sets confidence:'observed' when start_date_accuracy is 'verified'", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "f1",
          type: "Feature",
          geometry: { type: "Point", coordinates: [-100, 40] },
          properties: {
            core_details: { event_type: "work-zone", road_names: ["I-5"] },
            start_date_accuracy: "verified",
          },
        },
      ],
    };
    const [ev] = parseWzdx(JSON.stringify(feed), WZDX_SOURCE);
    expect(ev!.confidence).toBe("observed");
  });

  it("sets confidence:'likely' when start_date_accuracy is 'estimated'", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "f1",
          type: "Feature",
          geometry: { type: "Point", coordinates: [-100, 40] },
          properties: {
            core_details: { event_type: "work-zone", road_names: ["I-5"] },
            start_date_accuracy: "estimated",
          },
        },
      ],
    };
    const [ev] = parseWzdx(JSON.stringify(feed), WZDX_SOURCE);
    expect(ev!.confidence).toBe("likely");
  });

  // The worker presence confidence is the publisher's confidence in
  // are_workers_present, not in the work zone.
  it("does not read worker_presence.confidence as the event's certainty", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "f1",
          type: "Feature",
          geometry: { type: "Point", coordinates: [-100, 40] },
          properties: {
            core_details: { event_type: "work-zone", road_names: ["I-5"] },
            worker_presence: { are_workers_present: true, confidence: "low" },
          },
        },
      ],
    };
    const [ev] = parseWzdx(JSON.stringify(feed), WZDX_SOURCE);
    expect(ev!.confidence).toBeUndefined();
    expect(ev!.workersPresent).toBe(true);
  });

  it("prefers the date-accuracy signal over worker_presence confidence", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "f1",
          type: "Feature",
          geometry: { type: "Point", coordinates: [-100, 40] },
          properties: {
            core_details: { event_type: "work-zone", road_names: ["I-5"] },
            start_date_accuracy: "estimated",
            worker_presence: { are_workers_present: true, confidence: "low" },
          },
        },
      ],
    };
    const [ev] = parseWzdx(JSON.stringify(feed), WZDX_SOURCE);
    expect(ev!.confidence).toBe("likely");
  });

  it("leaves confidence unset when no verification signal is present", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "f1",
          type: "Feature",
          geometry: { type: "Point", coordinates: [-100, 40] },
          properties: {
            core_details: { event_type: "work-zone", road_names: ["I-5"] },
            is_start_date_verified: false,
          },
        },
      ],
    };
    const [ev] = parseWzdx(JSON.stringify(feed), WZDX_SOURCE);
    expect(ev!.confidence).toBeUndefined();
  });
});

describe("parseWzdx — deeper field extraction", () => {
  it("maps types_of_work→subtype, worker_presence, work_zone_type, event_status→status, name→label, per-lane restrictions, creation_date", () => {
    const feed = {
      type: "FeatureCollection",
      features: [
        {
          id: "f1",
          type: "Feature",
          geometry: {
            type: "LineString",
            coordinates: [
              [-100, 40],
              [-100.1, 40.1],
            ],
          },
          properties: {
            core_details: {
              event_type: "work-zone",
              road_names: ["I-10"],
              name: "Big Dig",
              creation_date: "2026-01-01T00:00:00Z",
            },
            types_of_work: [{ type_name: "surface-work" }],
            worker_presence: { are_workers_present: true },
            work_zone_type: "moving",
            event_status: "completed",
            start_date: "2026-01-02T00:00:00Z",
            lanes: [
              {
                order: 1,
                status: "closed",
                type: "general",
                restrictions: [{ type: "reduced-width", value: 3, unit: "meters" }],
              },
            ],
          },
        },
      ],
    };
    const [ev] = parseWzdx(JSON.stringify(feed), WZDX_SOURCE);
    expect(ev!.subtype).toBe("surface-work");
    expect(ev!.workersPresent).toBe(true);
    expect(ev!.workZoneType).toBe("moving");
    expect(ev!.status).toBe("archived");
    expect(ev!.label).toBe("Big Dig");
    expect(ev!.dataUpdatedAt).toBe("2026-01-01T00:00:00Z");
    expect(ev!.lanesAffected?.lanes?.[0]?.restrictions).toEqual([
      { type: "reduced-width", value: 3, unit: "meters" },
    ]);
  });
});

describe("parseWzdx — statewide Missouri v4.1 feed (registry format label 'json')", () => {
  const MODOT = join(import.meta.dirname, "fixtures/wzdx/modot-v41.json");
  const MODOT_SOURCE = { ...WZDX_SOURCE, id: "wzdx-missouri", attribution: "MoDOT" } as const;

  it("parses the same v4 shape the registry mislabels as plain json", () => {
    const events = parseWzdx(readFileSync(MODOT, "utf8"), MODOT_SOURCE);
    expect(events).toHaveLength(2);
    for (const ev of events) {
      expect(ev.sourceFormat).toBe("wzdx");
      expect(ev.type).toBe("roadworks");
      expect(ev.category).toBe("planned");
      expect(ev.isPlanned).toBe(true);
      expect(ev.geometry.type).toBe("LineString");
    }
  });

  it("reads validity, roads and lane impact off the core details", () => {
    const events = parseWzdx(readFileSync(MODOT, "utf8"), MODOT_SOURCE);
    // MoDOT publishes a single data source, so ids read `<src>:<data_source_id>:<id>`.
    const closed = events.find((e) => e.id === "wzdx-missouri:tms_work_zone:552055");
    expect(closed).toBeDefined();
    expect(closed!.validFrom).toBe("2026-05-29T05:00:00.0000000Z");
    expect(closed!.validTo).toBe("2026-08-31T05:00:00.0000000Z");
    expect(closed!.roadState).toBe("closed");
    expect(closed!.roads?.map((r) => r.name)).toContain("K");
    expect(closed!.description).toBe("BRIDGE RECONSTRUCTION");

    const partial = events.find((e) => e.id === "wzdx-missouri:tms_work_zone:549748");
    expect(partial!.roadState).toBe("some_lanes_closed");
  });
});

describe("parseWzdx — Québec City v3.1 feed (core fields on properties)", () => {
  const QC = join(import.meta.dirname, "fixtures/wzdx/quebec-v31.json");
  const QC_SOURCE = { ...WZDX_SOURCE, id: "wzdx-quebec", attribution: "Ville de Québec" } as const;

  it("lifts the v3 core fields so events classify instead of all landing as `other`", () => {
    const events = parseWzdx(readFileSync(QC, "utf8"), QC_SOURCE);
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.type !== "other")).toBe(true);

    const wz = events.find((e) => e.type === "roadworks");
    expect(wz).toBeDefined();
    expect(wz!.category).toBe("planned");
    expect(wz!.isPlanned).toBe(true);
    expect(wz!.roads?.map((r) => r.name)).toContain("Rue de Maisonneuve");
    expect(wz!.roadState).toBe("some_lanes_closed");
    expect(wz!.description).toContain("Rue de Maisonneuve");
  });

  it("maps a v3 detour record to the detour type", () => {
    const events = parseWzdx(readFileSync(QC, "utf8"), QC_SOURCE);
    const detour = events.find((e) => e.type === "detour");
    expect(detour).toBeDefined();
    expect(detour!.roads?.map((r) => r.name)).toContain("Rue Adanac");
  });

  it("keeps the v3 ids and validity window", () => {
    const events = parseWzdx(readFileSync(QC, "utf8"), QC_SOURCE);
    const wz = events.find((e) => e.type === "roadworks")!;
    expect(wz.id).toContain("TIC-Quebec/1:");
    expect(wz.validFrom).toBeTruthy();
    expect(wz.validTo).toBeTruthy();
  });

  it("reads 3.1's unitless reduced speed limit in the unit the catalogue gives the feed", () => {
    const body = (limit: unknown) => ({
      type: "FeatureCollection",
      road_event_feed_info: { version: "3.1" },
      features: [
        {
          type: "Feature",
          properties: {
            data_source_id: "ds",
            road_event_id: "e1",
            event_type: "work-zone",
            road_names: ["Boulevard Laurier"],
            direction: "eastbound",
            reduced_speed_limit: limit,
          },
          geometry: {
            type: "LineString",
            coordinates: [
              [-71.28, 46.77],
              [-71.27, 46.78],
            ],
          },
        },
      ],
    });
    const kmh = parseWzdx(body(30), { ...QC_SOURCE, speedUnit: "km/h" })[0]!;
    expect(kmh.speedLimitKph).toBe(30);
    const mph = parseWzdx(body(45), { ...QC_SOURCE, speedUnit: "mph" })[0]!;
    expect(mph.speedLimitKph).toBe(72.42);
    __resetSkips();
    const unstated = parseWzdx(body(30), QC_SOURCE)[0]!;
    expect(unstated.speedLimitKph).toBeUndefined();
    expect(drainSkipped(QC_SOURCE.id)).toEqual({ unknown_value: 1 });
  });

  it("leaves an already-v4 body untouched", () => {
    // The v4 fixture must classify identically after the lift is in place.
    const events = parseWzdx(readFileSync(FIXTURE_PATH, "utf8"), WZDX_SOURCE);
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((e) => e.type === "roadworks")).toBe(true);
  });
});

describe("parseWzdx — CWZ 1.0 spike (characterisation, feed not enabled)", () => {
  const CWZ = join(import.meta.dirname, "fixtures/wzdx/cwz-pbs.json");
  const CWZ_SOURCE = {
    ...WZDX_SOURCE,
    id: "cwz-pbs",
    attribution: "PurposeBuilt Systems",
  } as const;

  // Captured live from the one unkeyed CWZ 1.0 registry row. Its body is an
  // ordinary core_details-shaped FeatureCollection, so the v4 parser reads it
  // with no adapter — but the whole feed carries a single work zone. That, plus
  // two placeholder-key rows and a key-gated MassDOT, is why CWZ stays out of
  // the resolver: the standard needs no new code, it just has no coverage yet.
  it("reads a CWZ 1.0 body with the v4 parser, with no adapter", () => {
    const events = parseWzdx(readFileSync(CWZ, "utf8"), CWZ_SOURCE);
    expect(events).toHaveLength(1);
    const [ev] = events;
    expect(ev!.type).toBe("roadworks");
    expect(ev!.category).toBe("planned");
    expect(ev!.roads?.map((r) => r.name)).toContain("US-30 E");
    expect(ev!.roadState).toBe("closed");
    expect(ev!.geometry.type).toBe("LineString");
  });
});

describe("parseWzdx — every spec LaneStatus and VehicleImpact value", () => {
  const feature = (properties: Record<string, unknown>) => ({
    type: "Feature",
    properties,
    geometry: {
      type: "LineString",
      coordinates: [
        [-93.0, 41.0],
        [-93.01, 41.01],
      ],
    },
  });
  const v4 = (properties: Record<string, unknown>) =>
    parseWzdx(
      {
        type: "FeatureCollection",
        feed_info: { version: "4.2" },
        features: [
          feature({
            core_details: { data_source_id: "ds", id: "e1", event_type: "work-zone" },
            ...properties,
          }),
        ],
      },
      WZDX_SOURCE,
    )[0]!;
  const v31 = (properties: Record<string, unknown>) =>
    parseWzdx(
      {
        type: "FeatureCollection",
        road_event_feed_info: { version: "3.1" },
        features: [
          feature({ data_source_id: "ds", id: "e1", event_type: "work-zone", ...properties }),
        ],
      },
      WZDX_SOURCE,
    )[0]!;
  const twoLanes = (status: string) => ({
    lanes: [
      { order: 1, status, type: "general" },
      { order: 2, status: "open", type: "general" },
    ],
  });

  // A shifted lane stays open, displaced; a merging lane tapers and ends, so
  // it no longer carries traffic through the work zone and counts as closed.
  const LANE_STATUSES = {
    open: { status: "open", closed: 0 },
    closed: { status: "closed", closed: 1 },
    "shift-left": { status: "shift_left", closed: 0 },
    "shift-right": { status: "shift_right", closed: 0 },
    "merge-left": { status: "merge_left", closed: 1 },
    "merge-right": { status: "merge_right", closed: 1 },
    "alternating-flow": { status: "alternating", closed: 0 },
  } as const;

  it("covers the WZDx 4.2 LaneStatus enumeration", () => {
    expect(Object.keys(LANE_STATUSES).sort()).toEqual([...WZDX.laneStatus].sort());
  });

  it.each(Object.entries(LANE_STATUSES))("reads 4.x lane status %s", (raw, expected) => {
    const ev = v4(twoLanes(raw));
    expect(ev.lanesAffected).toMatchObject({ total: 2, closed: expected.closed });
    expect(ev.lanesAffected!.lanes).toEqual([
      { index: 1, status: expected.status, type: "general" },
      { index: 2, status: "open", type: "general" },
    ]);
  });

  // WZDx 3.1 LaneStatus is the 4.x set plus the deprecated `alternating-one-way`,
  // which 3.1 tells producers to replace with `alternating-flow`.
  it.each([
    ...Object.entries(LANE_STATUSES),
    ["alternating-one-way", LANE_STATUSES["alternating-flow"]] as const,
  ])("reads 3.1 lane status %s", (raw, expected) => {
    const ev = v31(twoLanes(raw));
    expect(ev.lanesAffected).toMatchObject({ total: 2, closed: expected.closed });
    expect(ev.lanesAffected!.lanes![0]).toEqual({
      index: 1,
      status: expected.status,
      type: "general",
    });
  });

  it("counts only travel lanes towards the lanes closed and the road's total", () => {
    const ev = v4({
      vehicle_impact: "all-lanes-open",
      lanes: [
        { order: 1, status: "closed", type: "shoulder" },
        { order: 2, status: "open", type: "general" },
        { order: 3, status: "closed", type: "parking" },
        { order: 4, status: "closed", type: "sidewalk" },
        { order: 5, status: "closed", type: "bike-lane" },
        { order: 6, status: "open", type: "two-way-center-turn-lane" },
        { order: 7, status: "closed", type: "median" },
      ],
    });
    expect(ev.lanesAffected).toMatchObject({ total: 2, closed: 0 });
    expect(ev.lanesAffected!.lanes).toHaveLength(7);
    expect(ev.severity).toBe("unknown");
  });

  it("numbers a lane without an order by its position, whatever its type", () => {
    const ev = v4({
      lanes: [
        { status: "closed", type: "shoulder" },
        { status: "open", type: "general" },
      ],
    });
    expect(ev.lanesAffected!.lanes!.map((l) => l.index)).toEqual([1, 2]);
  });

  it("counts a verification flag given as a string as unread, not as the boolean it spells", () => {
    __resetSkips();
    const ev = v4({
      is_start_position_verified: "true",
      is_end_position_verified: false,
      is_start_date_verified: "false",
      worker_presence: { are_workers_present: "yes" },
    });
    expect(ev.positionVerified).toEqual({ end: false });
    expect(ev.situation?.startVerified).toBeUndefined();
    expect(ev.workersPresent).toBeUndefined();
    expect(drainSkipped(WZDX_SOURCE.id)).toEqual({ unknown_value: 3 });
  });

  it("keeps a lane with a status outside the spec out of the lane list", () => {
    const ev = v4(twoLanes("reversed"));
    expect(ev.lanesAffected).toMatchObject({ total: 2, closed: 0 });
    expect(ev.lanesAffected!.lanes).toEqual([{ index: 2, status: "open", type: "general" }]);
  });

  it("reads a lane type or status naming an inherited property as any unknown one", () => {
    const lanes = (word: string) => ({
      lanes: [
        { order: 1, status: "closed", type: word },
        { order: 2, status: word, type: "general" },
      ],
    });
    __resetSkips();
    const unknown = v4(lanes("teleport")).lanesAffected;
    const counted = drainSkipped(WZDX_SOURCE.id);
    expect(counted).toHaveProperty("unknown_value");
    for (const word of ["constructor", "toString", "__proto__"]) {
      expect(v4(lanes(word)).lanesAffected).toEqual(unknown);
      expect(drainSkipped(WZDX_SOURCE.id)).toEqual(counted);
    }
  });

  const VEHICLE_IMPACTS = {
    "all-lanes-closed": { roadState: "closed", severity: "high" },
    "some-lanes-closed": { roadState: "some_lanes_closed", severity: "medium" },
    "all-lanes-open": { roadState: undefined, severity: "unknown" },
    "alternating-one-way": { roadState: "single_lane_alternating", severity: "medium" },
    "some-lanes-closed-merge-left": { roadState: "some_lanes_closed", severity: "medium" },
    "some-lanes-closed-merge-right": { roadState: "some_lanes_closed", severity: "medium" },
    "all-lanes-open-shift-left": { roadState: undefined, severity: "unknown" },
    "all-lanes-open-shift-right": { roadState: undefined, severity: "unknown" },
    "some-lanes-closed-split": { roadState: "some_lanes_closed", severity: "medium" },
    flagging: { roadState: undefined, severity: "unknown" },
    "temporary-traffic-signal": { roadState: undefined, severity: "unknown" },
    unknown: { roadState: undefined, severity: "unknown" },
  } as const;

  it("covers the WZDx 4.2 VehicleImpact enumeration", () => {
    expect(Object.keys(VEHICLE_IMPACTS).sort()).toEqual([...WZDX.vehicleImpact].sort());
  });

  it.each(Object.entries(VEHICLE_IMPACTS))("reads 4.x vehicle impact %s", (raw, expected) => {
    const ev = v4({ vehicle_impact: raw });
    expect(ev.roadState).toBe(expected.roadState);
    expect(ev.severity).toBe(expected.severity);
    expect(ev.lanesAffected).toEqual({ vehicleImpact: raw });
  });

  it.each(
    (
      [
        "all-lanes-closed",
        "some-lanes-closed",
        "all-lanes-open",
        "alternating-one-way",
        "unknown",
      ] as const
    ).map((raw) => [raw, VEHICLE_IMPACTS[raw]] as const),
  )("reads 3.1 vehicle impact %s", (raw, expected) => {
    const ev = v31({ vehicle_impact: raw });
    expect(ev.roadState).toBe(expected.roadState);
    expect(ev.severity).toBe(expected.severity);
  });

  it("reads the Québec v3.1 alternating-flow lane as alternating", () => {
    const events = parseWzdx(
      readFileSync(join(import.meta.dirname, "fixtures/wzdx/quebec-v31.json"), "utf8"),
      WZDX_SOURCE,
    );
    const wz = events.find((e) => e.type === "roadworks")!;
    expect(wz.lanesAffected!.lanes!.map((l) => l.status)).toEqual(["alternating", "open", "open"]);
    // The third lane is a sidewalk, no lane for traffic.
    expect(wz.lanesAffected).toMatchObject({ total: 2, closed: 0 });
  });

  it("carries shift and merge lanes into the situation's lane restriction", () => {
    const ev = v4({
      vehicle_impact: "some-lanes-closed-merge-left",
      lanes: [
        { order: 1, status: "open", type: "general" },
        { order: 2, status: "merge-left", type: "general" },
        { order: 3, status: "shift-left", type: "shoulder" },
      ],
    });
    const drafts = situationDrafts([ev], { source: WZDX_SOURCE });
    for (const d of drafts) {
      const checked = registry.validateDraft(d);
      expect(checked.ok ? [] : checked.issues).toEqual([]);
    }
    const effects = drafts.flatMap((d) => d["effects"] as Record<string, unknown>[]);
    // The shoulder is listed, but is no travel lane to count.
    expect(effects.find((e) => e["kind"] === "lane_restriction")).toMatchObject({
      vehicleImpact: "some_lanes_closed_merge_left",
      lanesTotal: 2,
      lanesClosed: 1,
      lanes: [
        { index: 1, status: "open", type: "general" },
        { index: 2, status: "merge_left", type: "general" },
        { index: 3, status: "shift_left", type: "shoulder" },
      ],
    });
  });
});

describe("parseWzdx — values of the wrong shape", () => {
  // biome-ignore lint/suspicious/noExplicitAny: the tests reach into a feed's nested JSON.
  type Rec = Record<string, any>;
  const base = () => JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as { features: Rec[] };
  const core = (feed: { features: Rec[] }) => feed.features[0]!["properties"]["core_details"];
  const draftsOf = (feed: object) =>
    situationDrafts(parseWzdx(feed, WZDX_SOURCE), { source: WZDX_SOURCE });
  const invalid = (feed: object, count: number) => {
    const drafts = draftsOf(feed);
    expect(drafts).toHaveLength(count);
    return drafts.filter((d) => !registry.validateDraft(d).ok).map((d) => d["id"]);
  };

  it("counts a road event whose geometry is no valid GeoJSON as having none", () => {
    __resetSkips();
    const feed = base();
    feed.features[1]!["geometry"] = { type: null, coordinates: [[-93.7, 41.6]] };
    feed.features[2]!["geometry"] = {
      type: "LineString",
      coordinates: [
        [-193.7, 41.6],
        [0, 0],
      ],
    };
    expect(parseWzdx(feed, WZDX_SOURCE)).toHaveLength(1);
    expect(drainSkipped(WZDX_SOURCE.id)).toMatchObject({ no_geometry: 2 });
    expect(invalid(feed, 1)).toEqual([]);
  });

  it("reads past a road name, direction or id that is no text", () => {
    const feed = base();
    core(feed)["road_names"] = [7, "I-80"];
    core(feed)["direction"] = { bound: "north" };
    core(feed)["data_source_id"] = { id: 1 };
    feed.features[0]!["id"] = " ";
    const [first] = parseWzdx(feed, WZDX_SOURCE);
    expect(first!.roads?.map((r) => r.name)).toEqual(["I-80"]);
    expect(first!.id).toMatch(/^test-dot:wzdx-\d+$/);
    expect(invalid(feed, 3)).toEqual([]);
  });

  it("does not trip over a 3.1 lane status that is no text", () => {
    const feed = JSON.parse(
      readFileSync(join(import.meta.dirname, "fixtures/wzdx/quebec-v31.json"), "utf8"),
    ) as { features: Rec[] };
    feed.features[0]!["properties"]["lanes"][0]["status"] = ["closed"];
    expect(() => parseWzdx(feed, WZDX_SOURCE)).not.toThrow();
    expect(invalid(feed, 2)).toEqual([]);
  });

  it("leaves out a blank restriction type or unit, and a lane order no lane could have", () => {
    __resetSkips();
    const feed = base();
    feed.features[0]!["properties"]["restrictions"] = [
      { type: "" },
      { type: "no-trucks", unit: " " },
    ];
    feed.features[0]!["properties"]["lanes"] = [
      { order: 2 ** 53, status: "closed", type: "general" },
      { order: 0.5, status: "open", type: "general" },
    ];
    const [first] = parseWzdx(feed, WZDX_SOURCE);
    expect(first!.restrictions).toEqual([{ type: "no-trucks" }]);
    expect(first!.lanesAffected?.lanes?.map((l) => l.index)).toEqual([1, 2]);
    expect(drainSkipped(WZDX_SOURCE.id)).toMatchObject({ unknown_value: 2 });
    expect(invalid(feed, 3)).toEqual([]);
  });
});
