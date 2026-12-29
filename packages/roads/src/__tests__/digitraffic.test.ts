import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDigitraffic } from "../digitraffic.js";
import { situationDrafts } from "../situation/assemble.js";
import type { SourceDescriptor } from "../types.js";

const readFixture = (name = "messages.json") =>
  readFileSync(join(import.meta.dirname, "fixtures/digitraffic", name), "utf8");

const DIGITRAFFIC_SOURCE = {
  id: "fi-digitraffic-events",
  attribution: "Fintraffic / digitraffic.fi",
  country: "FI",
  license: "CC-BY-4.0",
  licenseUrl: "https://www.digitraffic.fi/en/road-traffic/#license",
} as const;

const parseFixture = (name = "messages.json", source: SourceDescriptor = DIGITRAFFIC_SOURCE) =>
  parseDigitraffic(readFixture(name), source);

describe("parseDigitraffic — fixture", () => {
  const { licenseUrl: _licenseUrl, ...withoutUrl } = DIGITRAFFIC_SOURCE;

  it("parses at least one RoadEvent", () => {
    const events = parseFixture();
    expect(events.length).toBeGreaterThan(0);
  });

  it("emits sourceFormat:'digitraffic' on every event", () => {
    const events = parseFixture();
    expect(events.every((ev) => ev.sourceFormat === "digitraffic")).toBe(true);
  });

  it("emits domain:'roads' on every event", () => {
    const events = parseFixture();
    expect(events.every((ev) => ev.domain === "roads")).toBe(true);
  });

  it.each([
    ["with", DIGITRAFFIC_SOURCE],
    ["without", withoutUrl],
  ] as const)("emits kind:'event' %s a licence URL", (_label, source) => {
    const events = parseFixture("messages.json", source);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((ev) => ev.kind === "event")).toBe(true);
  });

  it("includes geometry on every emitted event", () => {
    const events = parseFixture();
    for (const ev of events) {
      expect(ev.geometry).toBeDefined();
      expect(ev.geometry.type).toMatch(
        /^(Point|LineString|Polygon|MultiPoint|MultiLineString|MultiPolygon)$/,
      );
    }
  });

  it("maps ROAD_WORK feature to type:'roadworks' with isPlanned:true", () => {
    const events = parseFixture();
    const rw = events.find((ev) => ev.type === "roadworks");
    expect(rw).toBeDefined();
    expect(rw!.isPlanned).toBe(true);
  });

  it("maps ACCIDENT_REPORT feature to type:'accident'", () => {
    const events = parseFixture();
    const acc = events.find((ev) => ev.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.type).toBe("accident");
  });

  it("skips geometry-less features and does not include them in output", () => {
    const events = parseFixture();
    const noGeo = events.find((ev) => ev.id.includes("GUID_FIXTURE_NOGEO"));
    expect(noGeo).toBeUndefined();
  });

  it("prefixes event id with source id", () => {
    const events = parseFixture();
    expect(events.every((ev) => ev.id.startsWith("fi-digitraffic-events:"))).toBe(true);
  });

  it("sets headline from announcements[0].title", () => {
    const events = parseFixture();
    const acc = events.find((ev) => ev.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.headline).toContain("Liikenneonnettomuus");
  });

  it("sets validFrom from timeAndDuration.startTime", () => {
    const events = parseFixture();
    const acc = events.find((ev) => ev.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.validFrom).toBe("2026-06-22T09:45:00Z");
  });

  it("sets validTo from timeAndDuration.endTime when present", () => {
    const events = parseFixture();
    const acc = events.find((ev) => ev.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.validTo).toBe("2026-06-22T12:00:00Z");
  });

  it("sets validTo to null when endTime is absent", () => {
    const events = parseFixture();
    const noEnd = events.find((ev) => ev.id.includes("GUID50465931"));
    expect(noEnd).toBeDefined();
    expect(noEnd!.validTo).toBeNull();
  });

  it("declares severity when a road-work phase carries it, derives it otherwise", () => {
    const events = parseFixture();
    expect(
      events.every((ev) => ev.severitySource === "declared" || ev.severitySource === "derived"),
    ).toBe(true);
    // the fixture's road-work phase has an explicit HIGHEST severity → declared/critical
    expect(
      events.some((ev) => ev.severitySource === "declared" && ev.severity === "critical"),
    ).toBe(true);
  });

  it("carries license from source descriptor via origin", () => {
    const events = parseFixture();
    for (const ev of events) {
      expect(ev.origin.kind).toBe("feed");
      if (ev.origin.kind === "feed") {
        expect(ev.origin.attribution.license).toBe("CC-BY-4.0");
      }
    }
  });

  it("accepts a pre-parsed object as well as a JSON string", () => {
    const obj = JSON.parse(readFixture());
    const events = parseDigitraffic(obj, DIGITRAFFIC_SOURCE);
    expect(events.length).toBeGreaterThan(0);
  });

  it("returns no events for an empty features array", () => {
    expect(
      parseDigitraffic({ type: "FeatureCollection", features: [] }, DIGITRAFFIC_SOURCE),
    ).toEqual([]);
  });

  it("returns no events for an invalid JSON string", () => {
    expect(parseDigitraffic("not-valid-json", DIGITRAFFIC_SOURCE)).toEqual([]);
  });

  it("returns no events for a missing features key", () => {
    expect(parseDigitraffic({ type: "FeatureCollection" }, DIGITRAFFIC_SOURCE)).toEqual([]);
  });
});

describe("parseDigitraffic — classification", () => {
  it("refines a road work by its work type and reads its coarse type from it", () => {
    const rw = parseFixture().find((ev) => ev.subtype === "MAINTENANCE");
    expect(rw).toMatchObject({ type: "roadworks", category: "planned", isPlanned: true });
    expect(rw!.situation?.classification).toEqual({
      kind: "roadworks",
      type: "works",
      subtype: "maintenance",
    });
  });

  it("classifies an accident report; a general announcement stays a coarse hazard", () => {
    const events = parseFixture();
    const acc = events.find((ev) => ev.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc!.situation?.classification).toEqual({ kind: "incident", type: "accident" });
    const general = events.filter(
      (ev) =>
        (ev.sourceRaw as { trafficAnnouncementType?: string }).trafficAnnouncementType ===
        "GENERAL",
    );
    expect(general.length).toBeGreaterThan(0);
    for (const ev of general) {
      expect(ev.type).toBe("hazard");
      expect(ev.situation?.classification).toBeUndefined();
    }
  });

  it("classifies weight restrictions and exempted transports", () => {
    const [weight] = parseFixture("weight-restriction.json");
    expect(weight!.type).toBe("dimension_restriction");
    expect(weight!.situation?.classification).toEqual({
      kind: "restriction",
      type: "dimension",
      subtype: "weight",
    });
    const [exempted] = parseFixture("exempted-transport.json");
    expect(exempted!.situation?.classification).toEqual({
      kind: "incident",
      type: "vehicle_hazard",
      subtype: "abnormal_load",
    });
  });
});

describe("parseDigitraffic — road extraction", () => {
  it("extracts road name and number from announcement locationDetails", () => {
    const events = parseFixture();
    const withRoad = events.find((e) => e.roads.length > 0);
    expect(withRoad).toBeDefined();
    expect(withRoad!.roads[0]!.name).toBeTruthy();
    expect(withRoad!.roads[0]!.ref).toBeTruthy();
  });
});

function parsePoint(properties: Record<string, unknown>) {
  const fc = {
    type: "FeatureCollection",
    features: [{ type: "Feature", geometry: { type: "Point", coordinates: [24, 60] }, properties }],
  };
  const events = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
  expect(events).toHaveLength(1);
  return events[0]!;
}

describe("parseDigitraffic — extended fields", () => {
  it("maps roadWorkPhases severity, workTypes→subtype, restrictions, comment, direction, raw", () => {
    const ev = parsePoint({
      situationId: "s1",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "Roadwork",
          comment: "Bridge work",
          locationDetails: {
            roadAddressLocation: {
              direction: "POS",
              directionDescription: "Helsinki",
              primaryPoint: { roadName: "Vt 4", roadAddress: { road: 4 } },
            },
          },
          roadWorkPhases: [
            {
              severity: "HIGHEST",
              workTypes: [{ type: "MAINTENANCE" }],
              restrictions: [{ type: "SINGLE_LANE_CLOSED", restriction: { name: "x" } }],
            },
          ],
        },
      ],
    });
    expect(ev.severity).toBe("critical");
    expect(ev.subtype).toBe("MAINTENANCE");
    expect(ev.restrictions).toEqual([{ type: "SINGLE_LANE_CLOSED" }]);
    expect(ev.description).toBe("Bridge work");
    expect(ev.direction).toBe("Helsinki");
    expect(ev.roads[0]!.name).toBe("Vt 4");
    expect(ev.sourceRaw?.["situationId"]).toBe("s1");
  });
});

describe("parseDigitraffic — deeper field extraction", () => {
  it("maps restriction value/unit, speed limit, roadState, secondaryPoint, description", () => {
    const ev = parsePoint({
      situationId: "s2",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "RW",
          location: { description: "Tie 3 between A and B" },
          locationDetails: {
            roadAddressLocation: {
              primaryPoint: { roadName: "Vt 3", roadAddress: { road: 3 } },
              secondaryPoint: { roadName: "Vt 3 end", roadAddress: { road: 3 } },
            },
          },
          roadWorkPhases: [
            {
              severity: "LOW",
              restrictions: [
                { type: "SPEED_LIMIT", restriction: { quantity: 50, unit: "km/h" } },
                { type: "SINGLE_LANE_CLOSED", restriction: { name: "x" } },
              ],
              workingHours: [{ weekday: "MONDAY", startTime: "07:00:00", endTime: "17:00:00" }],
            },
          ],
        },
      ],
    });
    expect(ev.restrictions).toContainEqual({ type: "SPEED_LIMIT", value: 50, unit: "km/h" });
    expect(ev.speedLimitKph).toBe(50);
    expect(ev.roadState).toBe("some_lanes_closed");
    // Working hours are site presence, not applicability: a phase that is
    // worked 07:00-17:00 still restricts traffic at 03:00.
    expect(ev.schedule).toBeUndefined();
    expect(ev.roads[0]!.to).toBe("Vt 3 end");
    expect(ev.description).toBe("Tie 3 between A and B");
  });
});

describe("parseDigitraffic — regions", () => {
  it("collects distinct municipality/province from primary and secondary points", () => {
    const events = parseFixture();
    const ev = events.find((e) => e.id.includes("GUID50465894"));
    expect(ev).toBeDefined();
    expect(ev!.regions).toBeDefined();
    expect(ev!.regions).toContain("Nousiainen");
    expect(ev!.regions).toContain("Varsinais-Suomi");
    // primary and secondary points repeat the same municipality/province → deduped
    expect(ev!.regions!.filter((r) => r === "Nousiainen")).toHaveLength(1);
  });

  it("includes areaLocation area names in regions", () => {
    const ev = parsePoint({
      situationId: "area1",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "RW",
          locationDetails: {
            areaLocation: {
              areas: [{ name: "Uusimaa" }, { name: "Pirkanmaa" }, { name: "Uusimaa" }],
            },
          },
          roadWorkPhases: [],
        },
      ],
    });
    expect(ev.regions).toEqual(["Uusimaa", "Pirkanmaa"]);
  });

  it("leaves regions unset when no administrative areas are present", () => {
    const ev = parsePoint({
      situationId: "noregions",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "RW",
          locationDetails: {
            roadAddressLocation: {
              primaryPoint: { roadName: "Vt 9", roadAddress: { road: 9 } },
            },
          },
          roadWorkPhases: [],
        },
      ],
    });
    expect(ev.regions).toBeUndefined();
  });
});

describe("parseDigitraffic — description from phase comments", () => {
  it("appends roadWorkPhases[].comment to the announcement comment", () => {
    const ev = parsePoint({
      situationId: "pc1",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "RW",
          comment: "Tietyö käynnissä.",
          locationDetails: {
            roadAddressLocation: {
              primaryPoint: { roadName: "Vt 5", roadAddress: { road: 5 } },
            },
          },
          roadWorkPhases: [
            { comment: "Vaihe 1: kaista suljettu." },
            { comment: "Vaihe 2: nopeusrajoitus." },
          ],
        },
      ],
    });
    expect(ev.description).toContain("Tietyö käynnissä.");
    expect(ev.description).toContain("Vaihe 1: kaista suljettu.");
    expect(ev.description).toContain("Vaihe 2: nopeusrajoitus.");
  });

  it("dedupes a phase comment identical to the announcement comment", () => {
    const ev = parsePoint({
      situationId: "pc2",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "RW",
          comment: "Sama teksti.",
          roadWorkPhases: [{ comment: "Sama teksti." }],
        },
      ],
    });
    expect(ev.description).toBe("Sama teksti.");
  });

  it("uses only phase comments when the announcement has no comment", () => {
    const ev = parsePoint({
      situationId: "pc3",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "RW",
          location: { description: "loc fallback" },
          roadWorkPhases: [{ comment: "Pelkkä vaihekommentti." }],
        },
      ],
    });
    expect(ev.description).toBe("Pelkkä vaihekommentti.");
  });
});

describe("parseDigitraffic — values the model cannot hold", () => {
  // biome-ignore lint/suspicious/noExplicitAny: the tests reach into a message's nested JSON.
  type Rec = Record<string, any>;
  const messages = () => JSON.parse(readFixture()) as { features: Rec[] };
  const announcement = (doc: { features: Rec[] }, i: number) =>
    doc.features[i]!["properties"]["announcements"][0];

  it("leaves a location code or table that is no whole number from 0 out of the TMC reference", () => {
    const doc = messages();
    announcement(doc, 0)["locationDetails"]["roadAddressLocation"]["primaryPoint"][
      "alertCLocation"
    ]["locationCode"] = -1;
    announcement(doc, 1)["location"]["locationTableNumber"] = 1.5;
    const events = parseDigitraffic(JSON.stringify(doc), DIGITRAFFIC_SOURCE);
    expect(events.find((e) => e.id.includes("GUID50465894"))!.externalRefs).toBeUndefined();
    expect(events.find((e) => e.id.includes("GUID50465931"))!.externalRefs?.tmc).toBeUndefined();
  });

  it("holds a message whose geometry is no valid GeoJSON as having none", () => {
    const doc = messages();
    const count = parseDigitraffic(JSON.stringify(doc), DIGITRAFFIC_SOURCE).length;
    delete doc.features[0]!["geometry"]["coordinates"];
    doc.features[1]!["geometry"] = { type: "Point", coordinates: [-181, 60] };
    expect(parseDigitraffic(JSON.stringify(doc), DIGITRAFFIC_SOURCE)).toHaveLength(count - 2);
  });
});

describe("parseDigitraffic — TMC / Alert-C external reference", () => {
  it("sets externalRefs.tmc from countryCode + locationTableNumber + alertC locationCode", () => {
    const events = parseFixture();
    const ev = events.find((e) => e.id.includes("GUID50465894"));
    expect(ev).toBeDefined();
    expect(ev!.externalRefs?.tmc).toEqual({ country: "6", table: 17, code: 24355 });
  });

  it("omits tmc but keeps an alertc-fi external ref when no country code is present", () => {
    const ev = parsePoint({
      situationId: "noctry",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "RW",
          location: {
            locationTableNumber: 17,
          },
          locationDetails: {
            roadAddressLocation: {
              primaryPoint: {
                roadName: "Vt 7",
                roadAddress: { road: 7 },
                alertCLocation: { locationCode: 12345 },
              },
            },
          },
          roadWorkPhases: [],
        },
      ],
    });
    expect(ev.externalRefs?.tmc).toBeUndefined();
    expect(ev.externalRefs?.external).toEqual({ system: "alertc-fi", code: "12345" });
  });

  it("leaves externalRefs unset when neither country nor location code is present", () => {
    const ev = parsePoint({
      situationId: "noref",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "RW",
          location: { description: "no codes" },
          roadWorkPhases: [],
        },
      ],
    });
    expect(ev.externalRefs).toBeUndefined();
  });
});

describe("parseDigitraffic — per-restriction validity window", () => {
  it("carries restriction.timeAndDuration onto that Restriction's validFrom/validTo", () => {
    const ev = parsePoint({
      situationId: "win1",
      situationType: "ROAD_WORK",
      announcements: [
        {
          title: "RW",
          roadWorkPhases: [
            {
              restrictions: [
                {
                  type: "SPEED_LIMIT",
                  restriction: {
                    quantity: 60,
                    unit: "km/h",
                    timeAndDuration: {
                      startTime: "2026-07-01T06:00:00Z",
                      endTime: "2026-07-01T18:00:00Z",
                    },
                  },
                },
                {
                  type: "SINGLE_LANE_CLOSED",
                  restriction: { name: "no window" },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(ev.restrictions).toContainEqual({
      type: "SPEED_LIMIT",
      value: 60,
      unit: "km/h",
      validFrom: "2026-07-01T06:00:00Z",
      validTo: "2026-07-01T18:00:00Z",
    });
    expect(ev.restrictions).toContainEqual({ type: "SINGLE_LANE_CLOSED" });
  });
});

describe("parseDigitraffic — phase-less feature fallback", () => {
  it("derives speedLimitKph from a Nopeusrajoitus announcement feature", () => {
    const ev = parsePoint({
      situationId: "pl1",
      situationType: "TRAFFIC_ANNOUNCEMENT",
      trafficAnnouncementType: "GENERAL",
      announcements: [
        {
          title: "TA",
          features: [{ name: "Nopeusrajoitus", quantity: 40, unit: "km/h" }],
          roadWorkPhases: [],
        },
      ],
    });
    expect(ev.speedLimitKph).toBe(40);
  });

  it("derives dimension restrictions from width/height/length/mass features", () => {
    const ev = parsePoint({
      situationId: "pl2",
      situationType: "TRAFFIC_ANNOUNCEMENT",
      trafficAnnouncementType: "GENERAL",
      announcements: [
        {
          title: "TA",
          features: [
            { name: "Ajoneuvon suurin sallittu leveys", quantity: 3.5, unit: "m" },
            { name: "Ajoneuvon suurin sallittu korkeus", quantity: 4.2, unit: "m" },
            { name: "Ajoneuvon suurin sallittu pituus", quantity: 25, unit: "m" },
            { name: "Ajoneuvon suurin sallittu massa", quantity: 44, unit: "t" },
          ],
          roadWorkPhases: [],
        },
      ],
    });
    expect(ev.restrictions).toContainEqual({ type: "width", value: 3.5, unit: "m" });
    expect(ev.restrictions).toContainEqual({ type: "height", value: 4.2, unit: "m" });
    expect(ev.restrictions).toContainEqual({ type: "length", value: 25, unit: "m" });
    expect(ev.restrictions).toContainEqual({ type: "weight", value: 44, unit: "t" });
  });

  it("ignores quantified speed and width features even when a phase gives neither limit", () => {
    const ev = parsePoint({
      situationId: "phase-without-limits",
      situationType: "TRAFFIC_ANNOUNCEMENT",
      trafficAnnouncementType: "GENERAL",
      announcements: [
        {
          title: "TA",
          features: [
            { name: "Nopeusrajoitus", quantity: 40, unit: "km/h" },
            { name: "Ajoneuvon suurin sallittu leveys", quantity: 3.5, unit: "m" },
          ],
          roadWorkPhases: [{ workTypes: [{ type: "MAINTENANCE" }] }],
        },
      ],
    });
    expect(ev.speedLimitKph).toBeUndefined();
    expect(ev.restrictions).toBeUndefined();
  });

  it("does not derive feature-based restrictions when roadWorkPhases are present", () => {
    const events = parseFixture();
    const rw = events.find((e) => e.id.includes("GUID50466272"));
    expect(rw).toBeDefined();
    // phase-based restriction only; no dimension restriction synthesised
    expect(rw!.restrictions).toEqual([{ type: "SINGLE_LANE_CLOSED" }]);
  });

  it("leaves speed/restrictions unset when phase-less features carry no structured data", () => {
    const events = parseFixture();
    // the accident fixture has phase-less features without quantities → nothing to derive
    const acc = events.find((e) => e.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.speedLimitKph).toBeUndefined();
    expect(acc!.restrictions).toBeUndefined();
  });
});

describe("parseDigitraffic — WEIGHT_RESTRICTION / EXEMPTED_TRANSPORT families", () => {
  it("maps a weight restriction to dimension_restriction with its tonnage and geometry", () => {
    const [ev] = parseFixture("weight-restriction.json");
    expect(ev).toBeDefined();
    expect(ev!.id).toBe("fi-digitraffic-events:GUID50451433");
    expect(ev!.type).toBe("dimension_restriction");
    expect(ev!.geometry.type).toBe("MultiLineString");
    expect(ev!.restrictions).toContainEqual({ type: "weight", value: 12, unit: "t" });
    expect(ev!.roads).toContainEqual(expect.objectContaining({ name: "12981" }));
    expect(ev!.validFrom).toBe("2025-08-18T07:24:23.872Z");
  });

  // Exempted transports are located by municipality rather than road address,
  // so theirs is the one family whose URL must request area geometry — without
  // it every record arrives with a null geometry and is dropped.
  it("maps an exempted transport to authority, carrying its validity window", () => {
    const [ev] = parseFixture("exempted-transport.json");
    expect(ev).toBeDefined();
    expect(ev!.id).toBe("fi-digitraffic-events:GUID50468062");
    expect(ev!.type).toBe("authority");
    expect(ev!.geometry.type).toBe("MultiPolygon");
    expect(ev!.validFrom).toBe("2026-07-31T07:30:00Z");
    expect(ev!.validTo).toBe("2026-07-31T09:00:00Z");
  });

  it("drops an exempted transport that arrives without area geometry", () => {
    const fc = JSON.parse(readFixture("exempted-transport.json")) as {
      features: { geometry: unknown }[];
    };
    fc.features[0]!.geometry = null;
    expect(parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE)).toEqual([]);
  });
});

describe("Digitraffic phase speed limits", () => {
  const limit = { type: "speed limit", restriction: { quantity: 50, unit: "km/h" } };
  const length = { type: "speed limit length", restriction: { quantity: 600, unit: "m" } };
  const timeAndDuration = { startTime: "2026-09-06T08:00:00Z", endTime: "2026-09-07T08:00:00Z" };
  const locationDetails = {
    roadAddressLocation: {
      direction: "both",
      primaryPoint: { roadAddress: { road: 9, roadSection: 2, distance: 0 } },
      secondaryPoint: { roadAddress: { road: 9, roadSection: 2, distance: 500 } },
    },
  };
  const phase = {
    timeAndDuration,
    locationDetails,
    restrictionsLiftable: false,
    restrictions: [limit, length, { type: "slow moving maintenance vehicle" }],
  };
  const a = [24, 60],
    b = [24.003, 60],
    c = [24.006, 60],
    d = [24.009, 60];
  const foreignPoint = { binary: "IzgkOAGMRw==" };
  function parse(
    phases: unknown[],
    {
      direction = "both",
      summarySpeed = 50,
      features = [],
      locationOpenLr,
      coordinates = [[a, d]],
      roadAddress = locationDetails.roadAddressLocation,
    }: {
      direction?: string;
      summarySpeed?: number;
      features?: unknown[];
      locationOpenLr?: unknown;
      coordinates?: number[][][];
      roadAddress?: typeof locationDetails.roadAddressLocation;
    } = {},
  ) {
    const events = parseDigitraffic(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "MultiLineString", coordinates },
            properties: {
              situationId: "speed",
              situationType: "road work",
              version: 1,
              versionTime: "2026-09-06T09:00:00Z",
              announcements: [
                {
                  title: "Roadworks",
                  timeAndDuration,
                  locationDetails: {
                    roadAddressLocation: { ...roadAddress, direction },
                  },
                  locationOpenLr,
                  features: [
                    { name: "Nopeusrajoitus", quantity: summarySpeed, unit: "km/h" },
                    ...features,
                  ],
                  roadWorkPhases: phases,
                },
              ],
            },
          },
        ],
      },
      DIGITRAFFIC_SOURCE,
    );
    expect(events).toHaveLength(1);
    const [draft] = situationDrafts(events, { source: DIGITRAFFIC_SOURCE });
    return {
      raw: events[0]!.restrictions,
      location: draft!["location"],
      effects: draft!["effects"] as { kind: string }[],
    };
  }
  // OpenLR v3 lines between a and d in opposite travel directions.
  const east = { binary: "CxEREiqqqxNHCAOEAAATGA==" };
  const west = { binary: "CxEStSqqqxNYCPx8AAATBw==" };
  const increasing = locationDetails.roadAddressLocation;
  const decreasing = {
    ...increasing,
    primaryPoint: increasing.secondaryPoint,
    secondaryPoint: increasing.primaryPoint,
  };
  function directed(
    direction: string,
    roadAddress: typeof increasing,
    locationOpenLr: unknown,
    coordinates = [
      [a, b],
      [b, d],
    ],
    parent = locationOpenLr,
  ) {
    return parse(
      [
        {
          ...phase,
          locationDetails: { roadAddressLocation: { ...roadAddress, direction } },
          locationOpenLr,
        },
      ],
      { direction, roadAddress, locationOpenLr: parent, coordinates },
    );
  }

  it.each([
    ["pos", increasing, east, [a, b, d]],
    ["neg", increasing, west, [d, b, a]],
    ["neg", decreasing, east, [a, b, d]],
    ["pos", decreasing, west, [d, b, a]],
  ] as const)(
    "orders %s travel by both addresses and the line reference",
    (dir, road, lr, expected) => {
      const { location, effects } = directed(dir, road, lr, [
        [b, d],
        [a, b],
      ]);
      expect(location).toMatchObject({
        direction: { basis: "geometry", value: "positive", text: dir },
        openlr: lr.binary,
        geometry: { type: "LineString", coordinates: expected },
      });
      expect(effects).toMatchObject([
        {
          kind: "speed_limit",
          normalization: "partial",
          direction: { basis: "geometry", value: "positive" },
        },
      ]);
      expect(effects[0]).not.toHaveProperty("partialLength");
    },
  );

  it("checks both outside anchors and the interior of a longer OpenLR line", () => {
    // Both reference points are about 100 m outside the work zone. The
    // middle reference point lies halfway along the 500 m source line.
    const ref = { binary: "CxEQviqqqxNIBQJ2AAATSAUCdgAAE3hJSQ==" };
    const { effects, location } = directed("pos", increasing, ref);
    expect(location).toMatchObject({ openlr: ref.binary, geometry: { coordinates: [a, b, d] } });
    expect(effects).toMatchObject([{ kind: "speed_limit", normalization: "partial" }]);
    for (const binary of [
      "CxEQviqqqxNIBQJ2AMgTSAUCdv84E3hJSQ==", // point off the road
      "CxEQviqqqxNIBQJ2AAATWAUCdgAAE3hJSQ==", // reversed middle bearing
      "CxEQviqqqxNIBQJ2AAATSAUCdgAAE2hJSQ==", // last bearing points away
      "CxEQviqqqxNIBQJ2AAATSAUCdgAAE3gBSQ==", // wrong starting offset
    ])
      expect(directed("pos", increasing, { binary }).location).not.toHaveProperty("openlr");
  });

  it("rejects conflicting, ambiguous, malformed and unplaced directional references", () => {
    for (const { location, effects } of [
      directed("neg", increasing, east),
      directed("pos", increasing, east, [[a, d]], west),
      directed("pos", increasing, { ...east, secondaryBinary: west.binary }),
      directed("pos", increasing, foreignPoint),
      directed("pos", increasing, { binary: `${east.binary}!` }),
      directed("pos", increasing, { binary: "CxEREiqqqxNHCAOEAAATGAA=" }), // undeclared offset
      directed("pos", increasing, { binary: "CxEREiqqqxNBFAOEAAATHQ==" }), // 1.2 km detour
      directed("pos", increasing, east, [
        [a, b],
        [c, d],
      ]),
      directed("pos", { ...increasing, secondaryPoint: increasing.primaryPoint }, east),
      ...[{ road: 10 }, { distance: 1500 }].map((edit) =>
        directed(
          "pos",
          {
            ...increasing,
            secondaryPoint: { roadAddress: { ...increasing.secondaryPoint.roadAddress, ...edit } },
          },
          east,
        ),
      ),
    ]) {
      expect(location).not.toHaveProperty("openlr");
      expect(effects).not.toContainEqual(expect.objectContaining({ kind: "speed_limit" }));
    }
  });

  it("consumes a whole-phase limit once and keeps the original evidence", () => {
    for (const p of [
      phase,
      { ...phase, restrictions: [{ ...limit, type: "SPEED_LIMIT" }] },
      { ...phase, restrictionsLiftable: true },
      { ...phase, restrictionsLiftable: undefined },
      { ...phase, locationOpenLr: foreignPoint },
    ]) {
      const { raw, effects } = parse([p]);
      expect(raw).toHaveLength(p.restrictions.length);
      expect(effects).toMatchObject([
        { kind: "speed_limit", limit: { value: 50, unit: "km/h" }, applicability: { kind: "all" } },
      ]);
    }
  });
  it("reorders a unique chain without changing the source vertices or missing part of its length", () => {
    const parts = [
      [b, c],
      [c, d],
      [a, b],
    ];
    const short = { ...length, restriction: { quantity: 300, unit: "m" } };
    const work = { ...phase, restrictions: [limit, short], locationOpenLr: foreignPoint };
    const { effects, location } = parse([work], { coordinates: parts });
    expect(location).toMatchObject({
      geometry: {
        type: "MultiLineString",
        coordinates: [
          [a, b],
          [b, c],
          [c, d],
        ],
      },
    });
    expect(location).not.toHaveProperty("openlr");
    expect(effects).toMatchObject([
      { kind: "speed_limit", normalization: "partial", partialLength: { value: 300, unit: "m" } },
    ]);
    expect(parts[0]).toEqual([b, c]);
  });

  it("refuses gaps, forks, merges, reversals, cycles and repeated interior vertices", () => {
    for (const parts of [
      [
        [b, c],
        [a, [24.003001, 60]],
      ],
      [
        [a, b],
        [b, c],
        [b, d],
      ],
      [
        [a, b],
        [c, b],
        [b, d],
      ],
      [
        [a, b],
        [c, b],
      ],
      [
        [a, b],
        [b, a],
      ],
      [
        [a, b],
        [c, d],
        [d, c],
      ],
      [
        [c, b, d],
        [a, b, c],
      ],
      [
        [a, b],
        [b, b],
        [b, c],
      ],
    ]) {
      const { effects, location } = parse([phase], { coordinates: parts });
      expect(effects).not.toContainEqual(expect.objectContaining({ kind: "speed_limit" }));
      expect(location).toMatchObject({ geometry: { coordinates: parts } });
    }
  });

  it("preserves a shorter limit without giving it a position or a routing cap", () => {
    const short = { ...length, restriction: { quantity: 100, unit: "m" } };
    expect(parse([{ ...phase, restrictions: [limit, short] }]).effects).toMatchObject([
      {
        kind: "speed_limit",
        normalization: "partial",
        limit: { value: 50, unit: "km/h" },
        partialLength: { value: 100, unit: "m" },
      },
    ]);
  });

  const stops = { type: "intermittent short term stops" };
  const stopWindow = { startTime: "2026-09-06T14:00:00+03:00", endTime: "2026-09-06T12:00:00Z" };
  const effective = {
    type: "intermittent stops and closure effective",
    restriction: { timeAndDuration: stopWindow },
  };
  const stopSummary = { name: "Liikenne pysäytetään ajoittain" };

  it("does not turn a separate intermittent closure into a permanent closure or an unqualified speed", () => {
    const restrictions = [limit, { type: "intermittent short term closure" }, effective];
    const { effects } = parse([{ ...phase, restrictions }]);
    expect(effects).toContainEqual(expect.objectContaining({ kind: "unsupported" }));
    expect(effects.map((e) => e.kind)).not.toContain("closure");
    expect(effects.map((e) => e.kind)).not.toContain("speed_limit");
    const closed = parse([{ ...phase, restrictions: [{ type: "road closed" }] }]);
    expect(closed.effects).toContainEqual(expect.objectContaining({ kind: "closure" }));
  });

  it("gives intermittent stops their own window without shortening the speed limit", () => {
    const restrictions = [effective, limit, { type: "road surface paved" }, stops];
    const { effects, raw } = parse([{ ...phase, restrictions }], { features: [stopSummary] });
    expect(raw).toContainEqual({
      type: effective.type,
      validFrom: stopWindow.startTime,
      validTo: stopWindow.endTime,
    });
    expect(effects).toHaveLength(2);
    expect(effects).toContainEqual(
      expect.objectContaining({
        kind: "lane_restriction",
        vehicleImpact: "intermittent_stops",
        validity: {
          status: "active",
          start: "2026-09-06T11:00:00.000Z",
          end: "2026-09-06T12:00:00.000Z",
        },
      }),
    );
    const speed = effects.find((e) => e.kind === "speed_limit");
    expect(speed).toMatchObject({ normalization: "complete", limit: { value: 50, unit: "km/h" } });
    expect(speed).not.toHaveProperty("validity");
  });

  it("rejects unpaired stops, ambiguous qualifiers and windows outside the phase", () => {
    for (const extra of [
      [stops],
      [effective],
      [stops, stops, effective],
      [stops, effective, effective],
      [stops, effective, { type: "intermittent short term closure" }],
      [stops, effective, { type: "road surface paved", restriction: { quantity: 5 } }],
      [stops, { ...effective, restriction: { ...effective.restriction, vehicleType: "car" } }],
      [stops, { ...effective, restriction: { ...effective.restriction, unit: "m" } }],
      [{ ...stops, restriction: { timeAndDuration: stopWindow } }, effective],
      ...[
        undefined,
        {},
        { startTime: stopWindow.startTime },
        { ...stopWindow, startTime: "2026-09-06T07:59:59Z" },
        { ...stopWindow, endTime: "2026-09-07T08:00:01Z" },
        { ...stopWindow, endTime: "2026-09-06T11:00:00Z" },
        { ...stopWindow, endTime: "2026-09-06T09:00:00Z" },
        { ...stopWindow, endTime: "2026-09-06T12:00:00" },
        { ...stopWindow, weekdays: ["Monday"] },
      ].map((timeAndDuration) => [stops, { ...effective, restriction: { timeAndDuration } }]),
    ]) {
      const { effects } = parse([{ ...phase, restrictions: [limit, ...extra] }]);
      expect(effects, JSON.stringify(extra)).not.toContainEqual(
        expect.objectContaining({ kind: "speed_limit" }),
      );
    }
    expect(parse([phase], { features: [stopSummary] }).effects).toContainEqual(
      expect.objectContaining({ kind: "unsupported" }),
    );
  });

  it("distinguishes narrowing, temporary signals and alternate traffic from a lane closure", () => {
    const restrictions = [
      limit,
      { type: "narrow lanes" },
      { type: "traffic lights" },
      { type: "single alternate line traffic" },
    ];
    const features = [
      "Ajokaistoja on kavennettu",
      "Paikalla tilapäinen liikennevalo-ohjaus",
      "Liikenne ohjataan vuorotellen tapahtumapaikan ohi",
    ].map((name) => ({ name }));
    const { effects } = parse([{ ...phase, restrictions }], { features });
    expect(effects).toHaveLength(4);
    expect(effects).toContainEqual(
      expect.objectContaining({ kind: "speed_limit", normalization: "complete" }),
    );
    for (const vehicleImpact of ["narrowed", "temporary_traffic_signal", "alternating_one_way"]) {
      expect(effects).toContainEqual(
        expect.objectContaining({ kind: "lane_restriction", vehicleImpact }),
      );
    }
    const closed = parse([{ ...phase, restrictions: [limit, { type: "single lane closed" }] }], {
      features: [{ name: "Ajokaista suljettu liikenteeltä" }],
    });
    expect(closed.effects).toHaveLength(2);
    expect(closed.effects).toContainEqual(
      expect.objectContaining({ vehicleImpact: "some_lanes_closed" }),
    );
  });

  it("requires two distinct addresses on one road before discarding a misplaced point", () => {
    for (const secondary of [
      { road: 9, roadSection: 2, distance: 0 },
      { road: 8, roadSection: 2, distance: 500 },
      { road: 9, roadSection: 2, distance: -1 },
    ]) {
      const roadAddressLocation = {
        ...locationDetails.roadAddressLocation,
        secondaryPoint: { roadAddress: secondary },
      };
      const work = {
        ...phase,
        locationDetails: { roadAddressLocation },
        locationOpenLr: foreignPoint,
      };
      const { effects } = parse([work], { roadAddress: roadAddressLocation });
      expect(effects).not.toContainEqual(expect.objectContaining({ kind: "speed_limit" }));
    }
  });

  it("requires compatible OpenLR references and matching summary qualifications", () => {
    const ref = { binary: "Iw9oSyylnA==" };
    const withRef = { ...phase, locationOpenLr: ref };
    expect(parse([withRef], { locationOpenLr: ref }).effects).toMatchObject([
      { kind: "speed_limit" },
    ]);
    for (const { effects } of [
      parse([withRef], { locationOpenLr: { binary: "other" } }),
      parse([withRef]),
      parse([{ ...phase, locationOpenLr: { binary: "CxBO3ir5lQEW1akI/TcBZgYP" } }]),
      parse([{ ...phase, locationOpenLr: { binary: "malformed" } }]),
      parse([{ ...phase, locationOpenLr: { ...foreignPoint, secondaryBinary: ref.binary } }]),
      parse([phase], { features: [{ name: "Ajokaistoja on kavennettu" }] }),
      parse([phase], { features: [{ name: "Tie on suljettu liikenteeltä" }] }),
      parse([{ ...phase, restrictions: [limit, { type: "traffic lights" }] }], {
        features: [{ name: "Paikalla tilapäinen liikennevalo-ohjaus", lane: 2 }],
      }),
    ])
      expect(effects).toContainEqual(expect.objectContaining({ kind: "unsupported" }));
  });

  it("never promotes the lowest limit to a work-zone cap alongside a vehicle restriction", () => {
    const width = { type: "vehicle width limit", restriction: { quantity: 3, unit: "m" } };
    const short = { ...length, restriction: { quantity: 100, unit: "m" } };
    const mixed = { ...phase, id: "narrow", restrictions: [limit, short, width] };
    for (const phases of [[mixed], [mixed, { ...phase, id: "next" }]]) {
      const { raw, effects } = parse(phases);
      expect(raw).toContainEqual({ type: "speed limit length", value: 100, unit: "m" });
      expect(effects).toContainEqual(
        expect.objectContaining({ kind: "speed_limit", normalization: "partial" }),
      );
    }
    const next = {
      ...phase,
      id: "next",
      restrictions: [{ type: "speed limit", restriction: { quantity: 30, unit: "km/h" } }],
    };
    expect(parse([mixed, next]).effects).not.toContainEqual(
      expect.objectContaining({ kind: "speed_limit" }),
    );
  });

  it("keeps unresolved speed evidence from becoming an unconditional limit", () => {
    for (const phases of [
      [phase, phase],
      [{ ...phase, restrictionsLiftable: "false" }],
      [{ ...phase, locationDetails: undefined }],
      [{ ...phase, timeAndDuration: undefined }],
      [{ ...phase, timeAndDuration: { ...timeAndDuration, startTime: "2026-09-06T09:30:00Z" } }],
      [{ ...phase, locationDetails: { roadAddressLocation: { direction: "pos" } } }],
      [{ ...phase, location: { description: "different section" } }],
      [{ ...phase, locationOpenLr: { binary: "" } }],
      [
        {
          ...phase,
          locationOpenLr: foreignPoint,
          locationDetails: {
            roadAddressLocation: {
              ...locationDetails.roadAddressLocation,
              secondaryPoint: { roadAddress: { road: 9, roadSection: 2, distance: 100 } },
            },
          },
        },
      ],
      ...[
        [limit, limit],
        [{ ...limit, restriction: { ...limit.restriction, vehicleType: "lorry" } }],
        [{ ...limit, timeAndDuration }],
        [limit, { ...length, restriction: { quantity: 0, unit: "m" } }],
        [limit, { type: "narrow lanes", restriction: { quantity: 2, unit: "m" } }],
        [limit, { ...length, restriction: { quantity: 600, unit: "ft" } }],
        [{ ...limit, restriction: { ...limit.restriction, unit: "mph" } }],
        [{ ...limit, restriction: { ...limit.restriction, quantity: 0 } }],
        [{ ...limit, restriction: { ...limit.restriction, timeAndDuration } }],
        [limit, { type: "intermittent short term closure" }],
        [limit, { type: "unknown restriction" }],
        [limit, { type: "traffic lights", restriction: false }],
      ].map((restrictions) => [{ ...phase, restrictions }]),
    ]) {
      const { effects } = parse(phases);
      expect(effects).not.toContainEqual(expect.objectContaining({ kind: "speed_limit" }));
      expect(effects, JSON.stringify(phases)).toContainEqual(
        expect.objectContaining({ kind: "unsupported" }),
      );
    }
    expect(parse([phase], { summarySpeed: 40 }).effects).toContainEqual(
      expect.objectContaining({ kind: "unsupported" }),
    );
    expect(parse([phase], { direction: "unknown" }).effects).toContainEqual(
      expect.objectContaining({ kind: "unsupported" }),
    );
  });
});
