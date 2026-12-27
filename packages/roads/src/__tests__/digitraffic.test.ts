import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseDigitraffic } from "../digitraffic.js";

const FIXTURE_PATH = join(import.meta.dirname, "fixtures/digitraffic/messages.json");

const DIGITRAFFIC_SOURCE = {
  id: "fi-digitraffic-events",
  attribution: "Fintraffic / digitraffic.fi",
  country: "FI",
  license: "CC-BY-4.0",
  licenseUrl: "https://www.digitraffic.fi/en/road-traffic/#license",
} as const;

describe("parseDigitraffic — fixture", () => {
  it("parses at least one RoadEvent", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    expect(events.length).toBeGreaterThan(0);
  });

  it("emits sourceFormat:'digitraffic' on every event", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    expect(events.every((ev) => ev.sourceFormat === "digitraffic")).toBe(true);
  });

  it("emits domain:'roads' on every event", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    expect(events.every((ev) => ev.domain === "roads")).toBe(true);
  });

  it("emits kind:'event' on every event", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    expect(events.every((ev) => ev.kind === "event")).toBe(true);
  });

  it("includes geometry on every emitted event", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    for (const ev of events) {
      expect(ev.geometry).toBeDefined();
      expect(ev.geometry.type).toMatch(
        /^(Point|LineString|Polygon|MultiPoint|MultiLineString|MultiPolygon)$/,
      );
    }
  });

  it("maps ROAD_WORK feature to type:'roadworks' with isPlanned:true", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    const rw = events.find((ev) => ev.type === "roadworks");
    expect(rw).toBeDefined();
    expect(rw!.isPlanned).toBe(true);
  });

  it("maps ACCIDENT_REPORT feature to type:'accident'", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    const acc = events.find((ev) => ev.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.type).toBe("accident");
  });

  it("skips geometry-less features and does not include them in output", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    const noGeo = events.find((ev) => ev.id.includes("GUID_FIXTURE_NOGEO"));
    expect(noGeo).toBeUndefined();
  });

  it("prefixes event id with source id", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    expect(events.every((ev) => ev.id.startsWith("fi-digitraffic-events:"))).toBe(true);
  });

  it("sets headline from announcements[0].title", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    const acc = events.find((ev) => ev.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.headline).toContain("Liikenneonnettomuus");
  });

  it("sets validFrom from timeAndDuration.startTime", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    const acc = events.find((ev) => ev.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.validFrom).toBe("2026-06-22T09:45:00Z");
  });

  it("sets validTo from timeAndDuration.endTime when present", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    const acc = events.find((ev) => ev.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.validTo).toBe("2026-06-22T12:00:00Z");
  });

  it("sets validTo to null when endTime is absent", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    const noEnd = events.find((ev) => ev.id.includes("GUID50465931"));
    expect(noEnd).toBeDefined();
    expect(noEnd!.validTo).toBeNull();
  });

  it("declares severity when a road-work phase carries it, derives it otherwise", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    expect(
      events.every((ev) => ev.severitySource === "declared" || ev.severitySource === "derived"),
    ).toBe(true);
    // the fixture's road-work phase has an explicit HIGHEST severity → declared/critical
    expect(
      events.some((ev) => ev.severitySource === "declared" && ev.severity === "critical"),
    ).toBe(true);
  });

  it("carries license from source descriptor via origin", () => {
    const json = readFileSync(FIXTURE_PATH, "utf8");
    const events = parseDigitraffic(json, DIGITRAFFIC_SOURCE);
    for (const ev of events) {
      expect(ev.origin.kind).toBe("feed");
      if (ev.origin.kind === "feed") {
        expect(ev.origin.attribution.license).toBe("CC-BY-4.0");
      }
    }
  });

  it("accepts a pre-parsed object as well as a JSON string", () => {
    const obj = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
    const events = parseDigitraffic(obj, DIGITRAFFIC_SOURCE);
    expect(events.length).toBeGreaterThan(0);
  });

  it("never throws on empty features array", () => {
    expect(() =>
      parseDigitraffic({ type: "FeatureCollection", features: [] }, DIGITRAFFIC_SOURCE),
    ).not.toThrow();
    expect(
      parseDigitraffic({ type: "FeatureCollection", features: [] }, DIGITRAFFIC_SOURCE),
    ).toEqual([]);
  });

  it("never throws on invalid JSON string", () => {
    expect(() => parseDigitraffic("not-valid-json", DIGITRAFFIC_SOURCE)).not.toThrow();
    expect(parseDigitraffic("not-valid-json", DIGITRAFFIC_SOURCE)).toEqual([]);
  });

  it("never throws on missing features key", () => {
    expect(() => parseDigitraffic({ type: "FeatureCollection" }, DIGITRAFFIC_SOURCE)).not.toThrow();
    expect(parseDigitraffic({ type: "FeatureCollection" }, DIGITRAFFIC_SOURCE)).toEqual([]);
  });
});

describe("parseDigitraffic — classification", () => {
  const parse = (fixture: string) =>
    parseDigitraffic(
      readFileSync(join(import.meta.dirname, "fixtures/digitraffic", fixture), "utf8"),
      DIGITRAFFIC_SOURCE,
    );

  it("refines a road work by its work type and reads its coarse type from it", () => {
    const rw = parse("messages.json").find((ev) => ev.subtype === "MAINTENANCE");
    expect(rw).toMatchObject({ type: "roadworks", category: "planned", isPlanned: true });
    expect(rw!.situation?.classification).toEqual({
      kind: "roadworks",
      type: "works",
      subtype: "maintenance",
    });
  });

  it("classifies an accident report; a general announcement stays a coarse hazard", () => {
    const events = parse("messages.json");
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
    const [weight] = parse("weight-restriction.json");
    expect(weight!.type).toBe("dimension_restriction");
    expect(weight!.situation?.classification).toEqual({
      kind: "restriction",
      type: "dimension",
      subtype: "weight",
    });
    const [exempted] = parse("exempted-transport.json");
    expect(exempted!.situation?.classification).toEqual({
      kind: "incident",
      type: "vehicle_hazard",
      subtype: "abnormal_load",
    });
  });
});

describe("parseDigitraffic — road extraction", () => {
  it("extracts road name and number from announcement locationDetails", () => {
    const events = parseDigitraffic(readFileSync(FIXTURE_PATH, "utf8"), DIGITRAFFIC_SOURCE);
    const withRoad = events.find((e) => e.roads.length > 0);
    expect(withRoad).toBeDefined();
    expect(withRoad!.roads[0]!.name).toBeTruthy();
    expect(withRoad!.roads[0]!.ref).toBeTruthy();
  });
});

describe("parseDigitraffic — extended fields", () => {
  it("maps roadWorkPhases severity, workTypes→subtype, restrictions, comment, direction, raw", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.severity).toBe("critical");
    expect(ev!.subtype).toBe("MAINTENANCE");
    expect(ev!.restrictions).toEqual([{ type: "SINGLE_LANE_CLOSED" }]);
    expect(ev!.description).toBe("Bridge work");
    expect(ev!.direction).toBe("Helsinki");
    expect(ev!.roads[0]!.name).toBe("Vt 4");
    expect(ev!.sourceRaw?.["situationId"]).toBe("s1");
  });
});

describe("parseDigitraffic — deeper field extraction", () => {
  it("maps restriction value/unit, speed limit, roadState, secondaryPoint, description", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
                    workingHours: [
                      { weekday: "MONDAY", startTime: "07:00:00", endTime: "17:00:00" },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.restrictions).toContainEqual({ type: "SPEED_LIMIT", value: 50, unit: "km/h" });
    expect(ev!.speedLimitKph).toBe(50);
    expect(ev!.roadState).toBe("some_lanes_closed");
    // Working hours are site presence, not applicability: a phase that is
    // worked 07:00-17:00 still restricts traffic at 03:00.
    expect(ev!.schedule).toBeUndefined();
    expect(ev!.roads[0]!.to).toBe("Vt 3 end");
    expect(ev!.description).toBe("Tie 3 between A and B");
  });
});

describe("parseDigitraffic — regions", () => {
  it("collects distinct municipality/province from primary and secondary points", () => {
    const events = parseDigitraffic(readFileSync(FIXTURE_PATH, "utf8"), DIGITRAFFIC_SOURCE);
    const ev = events.find((e) => e.id.includes("GUID50465894"));
    expect(ev).toBeDefined();
    expect(ev!.regions).toBeDefined();
    expect(ev!.regions).toContain("Nousiainen");
    expect(ev!.regions).toContain("Varsinais-Suomi");
    // primary and secondary points repeat the same municipality/province → deduped
    expect(ev!.regions!.filter((r) => r === "Nousiainen")).toHaveLength(1);
  });

  it("includes areaLocation area names in regions", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.regions).toEqual(["Uusimaa", "Pirkanmaa"]);
  });

  it("leaves regions unset when no administrative areas are present", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.regions).toBeUndefined();
  });
});

describe("parseDigitraffic — description from phase comments", () => {
  it("appends roadWorkPhases[].comment to the announcement comment", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.description).toContain("Tietyö käynnissä.");
    expect(ev!.description).toContain("Vaihe 1: kaista suljettu.");
    expect(ev!.description).toContain("Vaihe 2: nopeusrajoitus.");
  });

  it("dedupes a phase comment identical to the announcement comment", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
            situationId: "pc2",
            situationType: "ROAD_WORK",
            announcements: [
              {
                title: "RW",
                comment: "Sama teksti.",
                roadWorkPhases: [{ comment: "Sama teksti." }],
              },
            ],
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.description).toBe("Sama teksti.");
  });

  it("uses only phase comments when the announcement has no comment", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
            situationId: "pc3",
            situationType: "ROAD_WORK",
            announcements: [
              {
                title: "RW",
                location: { description: "loc fallback" },
                roadWorkPhases: [{ comment: "Pelkkä vaihekommentti." }],
              },
            ],
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.description).toBe("Pelkkä vaihekommentti.");
  });
});

describe("parseDigitraffic — values the model cannot hold", () => {
  // biome-ignore lint/suspicious/noExplicitAny: the tests reach into a message's nested JSON.
  type Rec = Record<string, any>;
  const messages = () => JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as { features: Rec[] };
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
    const events = parseDigitraffic(readFileSync(FIXTURE_PATH, "utf8"), DIGITRAFFIC_SOURCE);
    const ev = events.find((e) => e.id.includes("GUID50465894"));
    expect(ev).toBeDefined();
    expect(ev!.externalRefs?.tmc).toEqual({ country: "6", table: 17, code: 24355 });
  });

  it("omits tmc but keeps an alertc-fi external ref when no country code is present", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.externalRefs?.tmc).toBeUndefined();
    expect(ev!.externalRefs?.external).toEqual({ system: "alertc-fi", code: "12345" });
  });

  it("leaves externalRefs unset when neither country nor location code is present", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
            situationId: "noref",
            situationType: "ROAD_WORK",
            announcements: [
              {
                title: "RW",
                location: { description: "no codes" },
                roadWorkPhases: [],
              },
            ],
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.externalRefs).toBeUndefined();
  });
});

describe("parseDigitraffic — per-restriction validity window", () => {
  it("carries restriction.timeAndDuration onto that Restriction's validFrom/validTo", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.restrictions).toContainEqual({
      type: "SPEED_LIMIT",
      value: 60,
      unit: "km/h",
      validFrom: "2026-07-01T06:00:00Z",
      validTo: "2026-07-01T18:00:00Z",
    });
    expect(ev!.restrictions).toContainEqual({ type: "SINGLE_LANE_CLOSED" });
  });
});

describe("parseDigitraffic — phase-less feature fallback", () => {
  it("derives speedLimitKph from a Nopeusrajoitus announcement feature", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.speedLimitKph).toBe(40);
  });

  it("derives dimension restrictions from width/height/length/mass features", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.restrictions).toContainEqual({ type: "width", value: 3.5, unit: "m" });
    expect(ev!.restrictions).toContainEqual({ type: "height", value: 4.2, unit: "m" });
    expect(ev!.restrictions).toContainEqual({ type: "length", value: 25, unit: "m" });
    expect(ev!.restrictions).toContainEqual({ type: "weight", value: 44, unit: "t" });
  });

  it("ignores quantified speed and width features even when a phase gives neither limit", () => {
    const fc = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [24, 60] },
          properties: {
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
          },
        },
      ],
    };
    const [ev] = parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE);
    expect(ev!.speedLimitKph).toBeUndefined();
    expect(ev!.restrictions).toBeUndefined();
  });

  it("does not derive feature-based restrictions when roadWorkPhases are present", () => {
    const events = parseDigitraffic(readFileSync(FIXTURE_PATH, "utf8"), DIGITRAFFIC_SOURCE);
    const rw = events.find((e) => e.id.includes("GUID50466272"));
    expect(rw).toBeDefined();
    // phase-based restriction only; no dimension restriction synthesised
    expect(rw!.restrictions).toEqual([{ type: "SINGLE_LANE_CLOSED" }]);
  });

  it("leaves speed/restrictions unset when phase-less features carry no structured data", () => {
    const events = parseDigitraffic(readFileSync(FIXTURE_PATH, "utf8"), DIGITRAFFIC_SOURCE);
    // the accident fixture has phase-less features without quantities → nothing to derive
    const acc = events.find((e) => e.id.includes("GUID_FIXTURE_ACCIDENT"));
    expect(acc).toBeDefined();
    expect(acc!.speedLimitKph).toBeUndefined();
    expect(acc!.restrictions).toBeUndefined();
  });
});

describe("parseDigitraffic — WEIGHT_RESTRICTION / EXEMPTED_TRANSPORT families", () => {
  const load = (name: string) =>
    readFileSync(join(import.meta.dirname, `fixtures/digitraffic/${name}.json`), "utf8");

  it("maps a weight restriction to dimension_restriction with its tonnage and geometry", () => {
    const [ev] = parseDigitraffic(load("weight-restriction"), DIGITRAFFIC_SOURCE);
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
    const [ev] = parseDigitraffic(load("exempted-transport"), DIGITRAFFIC_SOURCE);
    expect(ev).toBeDefined();
    expect(ev!.id).toBe("fi-digitraffic-events:GUID50468062");
    expect(ev!.type).toBe("authority");
    expect(ev!.geometry.type).toBe("MultiPolygon");
    expect(ev!.validFrom).toBe("2026-07-31T07:30:00Z");
    expect(ev!.validTo).toBe("2026-07-31T09:00:00Z");
  });

  it("drops an exempted transport that arrives without area geometry", () => {
    const fc = JSON.parse(load("exempted-transport")) as { features: { geometry: unknown }[] };
    fc.features[0]!.geometry = null;
    expect(parseDigitraffic(JSON.stringify(fc), DIGITRAFFIC_SOURCE)).toEqual([]);
  });
});
