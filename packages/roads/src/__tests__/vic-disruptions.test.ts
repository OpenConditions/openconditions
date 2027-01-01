import { readFileSync } from "node:fs";
import { join } from "node:path";
import { __resetSkips, drainSkipped } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { situationDrafts } from "../situation/assemble.js";
import type { SourceDescriptor } from "../types.js";
import { parseVicDisruptions } from "../vic-disruptions.js";

const PLANNED: SourceDescriptor = {
  id: "au-vic-transportvic-planned-events",
  attribution: "Department of Transport and Planning (Victoria)",
  country: "AU",
  license: "CC-BY-4.0",
};
const UNPLANNED: SourceDescriptor = { ...PLANNED, id: "au-vic-transportvic-unplanned-events" };

const load = (name: string) =>
  readFileSync(join(import.meta.dirname, `fixtures/vic-au/${name}.json`), "utf8");

describe("parseVicDisruptions — values the model cannot hold", () => {
  type Rec = Record<string, unknown>;
  const planned = () => JSON.parse(load("planned")) as { disruptions: Rec[] };

  it("keeps only the nested geometries that are valid ones", () => {
    const doc = planned();
    (doc.disruptions[1]!["geometry"] as { geometries: Rec[] }).geometries[0]!["type"] = 1;
    const ev = parseVicDisruptions(JSON.stringify(doc), PLANNED).find((e) =>
      e.id.endsWith("PLN-90002"),
    );
    expect(ev!.geometry).toEqual({ type: "Point", coordinates: [144.9801, -37.8422] });
  });

  it("does not take an event type for an inherited key", () => {
    const doc = planned();
    doc.disruptions[0]!["eventType"] = "constructor";
    doc.disruptions[0]!["eventSubtype"] = "toString";
    const [ev] = parseVicDisruptions(JSON.stringify(doc), PLANNED);
    expect(ev!.type).toBe("other");
  });

  it("leaves out and counts a recurrence whose duration is no ISO 8601 duration", () => {
    __resetSkips();
    const doc = planned();
    const duration = doc.disruptions[0]!["duration"] as { recurrences: Rec[] };
    duration.recurrences[0]!["duration"] = "eight hours";
    const [ev] = parseVicDisruptions(JSON.stringify(doc), PLANNED);
    expect(ev!.schedule ?? []).toEqual([]);
    expect(drainSkipped(PLANNED.id)).toMatchObject({ unknown_value: 1 });
  });
});

describe("parseVicDisruptions — planned v1", () => {
  it("maps a planned disruption to roadworks with its validity window and impact", () => {
    const [ev] = parseVicDisruptions(load("planned"), PLANNED);
    expect(ev).toBeDefined();
    expect(ev!.id).toBe("au-vic-transportvic-planned-events:PLN-90001");
    expect(ev!.sourceFormat).toBe("vic-disruptions");
    expect(ev!.type).toBe("roadworks");
    expect(ev!.category).toBe("planned");
    expect(ev!.isPlanned).toBe(true);
    expect(ev!.validFrom).toBe("2026-08-03T09:00:00.000Z");
    expect(ev!.validTo).toBe("2026-08-29T05:00:00.000Z");
    expect(ev!.lanesAffected).toEqual({ closed: 2 });
    expect(ev!.speedLimitKph).toBe(40);
    expect(ev!.delaySeconds).toBe(600);
    expect(ev!.roads).toEqual([{ name: "Monash Freeway", direction: "Inbound" }]);
  });

  it("unwraps a single nested geometry out of the GeometryCollection wrapper", () => {
    const [ev] = parseVicDisruptions(load("planned"), PLANNED);
    expect(ev!.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [145.0421, -37.8512],
        [145.0688, -37.8674],
      ],
    });
  });

  it("keeps a genuine multi-shape wrapper as a GeometryCollection", () => {
    const events = parseVicDisruptions(load("planned"), PLANNED);
    const event = events.find((e) => e.id.endsWith("PLN-90002"))!;
    expect(event.geometry.type).toBe("GeometryCollection");
    expect(event.type).toBe("public_event");
  });

  it("maps a recurrence to the canonical Melbourne-local schedule", () => {
    const [ev] = parseVicDisruptions(load("planned"), PLANNED);
    expect(ev!.schedule).toEqual([
      {
        scheduleTimezone: "Australia/Melbourne",
        byDay: ["MO", "TU", "WE", "TH"],
        startDate: "2026-08-03",
        endDate: "2026-08-29",
        startTime: "21:00",
        duration: "PT8H",
      },
    ]);
  });

  it("skips a record with no usable geometry", () => {
    const events = parseVicDisruptions(load("planned"), PLANNED);
    expect(events.map((e) => e.id)).not.toContain("au-vic-transportvic-planned-events:PLN-NOGEO");
    expect(events).toHaveLength(2);
  });
});

describe("parseVicDisruptions — unplanned v2", () => {
  it("maps a FeatureCollection feature through the eventType crosswalk", () => {
    const events = parseVicDisruptions(load("unplanned"), UNPLANNED);
    const byId = new Map(events.map((e) => [e.id, e]));

    const crash = byId.get("au-vic-transportvic-unplanned-events:UNP-5001")!;
    expect(crash.type).toBe("accident");
    expect(crash.category).toBe("incident");
    expect(crash.isPlanned).toBe(false);
    expect(crash.geometry).toEqual({ type: "Point", coordinates: [144.9631, -37.8136] });
    expect(crash.roads).toEqual([{ name: "Flinders Street", direction: "Eastbound" }]);
    expect(crash.dataUpdatedAt).toBe("2026-07-31T06:40:00.000Z");
    expect(crash.validFrom).toBe("2026-07-31T06:12:00.000Z");

    expect(byId.get("au-vic-transportvic-unplanned-events:UNP-5002")!.type).toBe("weather");
  });

  it("skips a feature with null geometry", () => {
    const events = parseVicDisruptions(load("unplanned"), UNPLANNED);
    expect(events).toHaveLength(2);
  });
});

describe("Victoria's local days and directions", () => {
  const planned = (start: string, end: string) => {
    const disruption = {
      id: "P",
      eventType: "Roadworks",
      roadName: "Hume Highway",
      impact: { direction: "Southbound" },
      duration: {
        start,
        end,
        recurrences: [{ startDay: 0, daysDuration: 5, startTime: "07:00", duration: "PT9H" }],
      },
      geometry: { type: "Point", coordinates: [145, -37] },
    };
    const body = JSON.stringify({ disruptions: [disruption] });
    const [draft] = situationDrafts(parseVicDisruptions(body, PLANNED), { source: PLANNED });
    return draft as { validity: { periods: object[] }; location: object };
  };

  it("starts a recurrence on the day it is in Melbourne", () => {
    // Monday 3 August, 07:00 in Melbourne, is Sunday evening in UTC.
    const works = planned("2026-08-02T21:00:00Z", "2026-08-28T06:00:00Z");
    expect(works.validity.periods).toMatchObject([
      { startDate: "2026-08-03", endDate: "2026-08-28", scheduleTimezone: "Australia/Melbourne" },
    ]);
    // A day named as such is that day.
    expect(planned("2026-08-03", "2026-08-28").validity.periods).toMatchObject([
      { startDate: "2026-08-03", endDate: "2026-08-28" },
    ]);
  });

  it("publishes the direction both datasets state", () => {
    expect(planned("2026-08-03", "2026-08-28").location).toMatchObject({
      direction: { basis: "compass", compass: "S" },
    });
    const feature = {
      type: "Feature",
      geometry: { type: "Point", coordinates: [145, -37] },
      properties: {
        id: "U",
        eventType: "Crash",
        roadName: "Flinders Street",
        direction: "Eastbound",
      },
    };
    const body = JSON.stringify({ type: "FeatureCollection", features: [feature] });
    const [draft] = situationDrafts(parseVicDisruptions(body, UNPLANNED), { source: UNPLANNED });
    expect(draft!["location"]).toMatchObject({ direction: { basis: "compass", compass: "E" } });
  });
});

describe("parseVicDisruptions — malformed input", () => {
  it("refuses unparseable JSON and an unrecognised envelope, and reads an empty one", () => {
    for (const body of ["not json", '{"nothing":true}', "[]"])
      expect(() => parseVicDisruptions(body, PLANNED), body).toThrow("the disruption list");
    expect(parseVicDisruptions('{"disruptions":[]}', PLANNED)).toEqual([]);
    expect(parseVicDisruptions('{"features":[]}', PLANNED)).toEqual([]);
  });
});
