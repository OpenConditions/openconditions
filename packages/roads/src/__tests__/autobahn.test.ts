import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drainUnread } from "@openconditions/ingest-framework";
import { describe, expect, it, vi } from "vitest";
import { parseAutobahn } from "../autobahn.js";
import { parseEvents } from "./helpers/readers.js";
import { testFeed } from "./helpers/test-feeds.js";

const FIXTURE_PATH = join(import.meta.dirname, "fixtures/autobahn/warning.json");

const AUTOBAHN_SOURCE = {
  id: "de-autobahn-events",
  attribution: "Autobahn GmbH des Bundes",
  country: "DE",
  license: "DL-DE-BY-2.0",
  licenseUrl: "https://www.govdata.de/dl-de/by-2-0",
} as const;

describe("parseAutobahn — values of the wrong shape", () => {
  const warnings = () =>
    JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as { warning: Record<string, unknown>[] };

  it("leaves out an item whose geometry or coordinate is no position", () => {
    const doc = warnings();
    const count = parseAutobahn(JSON.stringify(doc), AUTOBAHN_SOURCE, "warning").length;
    doc.warning[0]!["geometry"] = { type: "Point", coordinates: [200, 49] };
    expect(parseAutobahn(JSON.stringify(doc), AUTOBAHN_SOURCE, "warning")).toHaveLength(count - 1);
  });

  it("reads past a blank identifier", () => {
    const doc = warnings();
    doc.warning[0]!["identifier"] = "";
    const ids = parseAutobahn(JSON.stringify(doc), AUTOBAHN_SOURCE, "warning").map((e) => e.id);
    expect(ids.every((id) => !id.endsWith(":"))).toBe(true);
  });

  it("makes no record of its own of an item whose identifier nobody can read", () => {
    const doc = warnings();
    const count = parseAutobahn(JSON.stringify(doc), AUTOBAHN_SOURCE, "warning").length;
    drainUnread(AUTOBAHN_SOURCE.id);
    doc.warning[0]!["identifier"] = { value: doc.warning[0]!["identifier"] };
    expect(parseAutobahn(JSON.stringify(doc), AUTOBAHN_SOURCE, "warning")).toHaveLength(count - 1);
    expect(drainUnread(AUTOBAHN_SOURCE.id)).toMatchObject({
      ids: [expect.stringContaining("EVA--vi-nogeo")],
      unnamed: 1,
    });
  });
});

const parseWarnings = () =>
  parseAutobahn(readFileSync(FIXTURE_PATH, "utf8"), AUTOBAHN_SOURCE, "warning");

describe("parseAutobahn — warning fixture", () => {
  it("parses at least one RoadEvent", () => {
    const events = parseWarnings();

    expect(events.length).toBeGreaterThan(0);
  });

  it("emits sourceFormat:'autobahn' and domain:'roads' on every event", () => {
    const events = parseWarnings();

    expect(events.every((ev) => ev.sourceFormat === "autobahn")).toBe(true);
    expect(events.every((ev) => ev.domain === "roads")).toBe(true);
  });

  it("emits kind:'event' on every event", () => {
    const events = parseWarnings();

    expect(events.every((ev) => ev.kind === "event")).toBe(true);
  });

  it("includes geometry on every emitted event", () => {
    const events = parseWarnings();

    for (const ev of events) {
      expect(ev.geometry).toBeDefined();
      expect(ev.geometry.type).toMatch(
        /^(Point|LineString|Polygon|MultiPoint|MultiLineString|MultiPolygon)$/,
      );
    }
  });

  it("prefers GeoJSON geometry (LineString) over coordinate Point when both are present", () => {
    const events = parseWarnings();

    const flowItem = events.find((ev) =>
      ev.id.includes("INRIX--vi-avl.2026-06-22_18-23-00-000_001.de0"),
    );
    expect(flowItem).toBeDefined();
    expect(flowItem!.geometry.type).toBe("LineString");
  });

  it("falls back to coordinate Point when GeoJSON geometry is absent", () => {
    const events = parseWarnings();

    const blockedItem = events.find((ev) =>
      ev.id.includes("EVA--vi-blk.2026-06-22_10-00-00-000.de1"),
    );
    expect(blockedItem).toBeDefined();
    expect(blockedItem!.geometry.type).toBe("Point");
    const point = blockedItem!.geometry as { type: "Point"; coordinates: [number, number] };
    expect(point.coordinates[0]).toBeCloseTo(9.0);
    expect(point.coordinates[1]).toBeCloseTo(51.0);
  });

  it("skips items with neither geometry nor coordinate and does not throw", () => {
    const events = parseWarnings();

    const noGeoItem = events.find((ev) => ev.id.includes("EVA--vi-nogeo"));
    expect(noGeoItem).toBeUndefined();
  });

  it("coerces string isBlocked:'true' to roadState:'closed'", () => {
    const events = parseWarnings();

    const blockedItem = events.find((ev) =>
      ev.id.includes("EVA--vi-blk.2026-06-22_10-00-00-000.de1"),
    );
    expect(blockedItem).toBeDefined();
    expect(blockedItem!.roadState).toBe("closed");
  });

  it("leaves roadState undefined when isBlocked is 'false'", () => {
    const events = parseWarnings();

    const nonBlocked = events.find((ev) =>
      ev.id.includes("INRIX--vi-avl.2026-06-22_18-23-00-000_001.de0"),
    );
    expect(nonBlocked).toBeDefined();
    expect(nonBlocked!.roadState).toBeUndefined();
  });

  it("joins description string array into a single string", () => {
    const events = parseWarnings();

    const flowItem = events.find((ev) =>
      ev.id.includes("INRIX--vi-avl.2026-06-22_18-23-00-000_001.de0"),
    );
    expect(flowItem).toBeDefined();
    expect(typeof flowItem!.description).toBe("string");
    expect(flowItem!.description).toContain("Beginn:");
    expect(flowItem!.description).toContain("Im Stillstand");
  });

  it("maps flow fields (delayTimeValue/abnormalTrafficType) to type:'congestion' category:'conditions'", () => {
    const events = parseWarnings();

    const flowItem = events.find((ev) =>
      ev.id.includes("INRIX--vi-avl.2026-06-22_18-23-00-000_001.de0"),
    );
    expect(flowItem).toBeDefined();
    expect(flowItem!.type).toBe("congestion");
    expect(flowItem!.category).toBe("conditions");
  });

  it("sets severitySource:'derived' on every event", () => {
    const events = parseWarnings();

    expect(events.every((ev) => ev.severitySource === "derived")).toBe(true);
  });

  it("derives 'high' severity for isBlocked:'true' (roadState:'closed')", () => {
    const events = parseWarnings();

    const blockedItem = events.find((ev) =>
      ev.id.includes("EVA--vi-blk.2026-06-22_10-00-00-000.de1"),
    );
    expect(blockedItem).toBeDefined();
    expect(blockedItem!.severity).toBe("high");
  });

  it("prefixes event id with source id", () => {
    const events = parseWarnings();

    expect(events.every((ev) => ev.id.startsWith("de-autobahn-events:"))).toBe(true);
  });

  it("carries license from the source descriptor via origin", () => {
    const events = parseWarnings();

    for (const ev of events) {
      expect(ev.origin.kind).toBe("feed");
      if (ev.origin.kind === "feed") {
        expect(ev.origin.attribution.license).toBe("DL-DE-BY-2.0");
      }
    }
  });

  it("coerces parseable startTimestamp to ISO string", () => {
    const events = parseWarnings();

    const isoItem = events.find((ev) =>
      ev.id.includes("INRIX--vi-avl.2026-06-22_18-23-00-000_001.de0"),
    );
    expect(isoItem).toBeDefined();
    expect(isoItem!.validFrom).toMatch(/^\d{4}-\d{2}-\d{2}/);
  });

  it("returns null validFrom when startTimestamp is null", () => {
    const feed = {
      warning: [
        {
          identifier: "null-ts-test",
          isBlocked: "false",
          title: "Test item with null timestamp",
          startTimestamp: null,
          coordinate: { lat: 52.5, long: 13.4 },
          description: ["Test"],
        },
      ],
    };
    const events = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "warning");
    expect(events.length).toBe(1);
    expect(events[0]!.validFrom).toBeNull();
  });

  it("returns no events for an empty warning array", () => {
    expect(parseAutobahn(JSON.stringify({ warning: [] }), AUTOBAHN_SOURCE, "warning")).toEqual([]);
  });

  it("refuses a missing service key and an invalid JSON string", () => {
    for (const body of ["{}", '{"warning":null}', '{"message":"down"}', "not-valid-json"])
      expect(() => parseAutobahn(body, AUTOBAHN_SOURCE)).toThrow("the Autobahn answer");
  });
});

describe("parseAutobahn — roadworks service", () => {
  it("maps roadworks service to type:'roadworks' with isPlanned:true", () => {
    const feed = {
      roadworks: [
        {
          identifier: "rw-001",
          isBlocked: "false",
          title: "A1 | Neuhaus - Quierschied",
          startTimestamp: "2026-06-23T08:30:00Z",
          coordinate: { lat: 49.31, long: 6.97 },
          description: ["Baustelle"],
        },
      ],
    };
    const events = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "roadworks");
    expect(events.length).toBe(1);
    expect(events[0]!.type).toBe("roadworks");
    expect(events[0]!.isPlanned).toBe(true);
  });
});

describe("parseAutobahn — classification", () => {
  const item = (extra: Record<string, unknown>) => ({
    identifier: "x-1",
    title: "A1 | Neuhaus - Quierschied",
    coordinate: { lat: 49.31, long: 6.97 },
    ...extra,
  });

  it("keeps each service's coarse type and classifies by display type", () => {
    const [closure] = parseAutobahn(
      JSON.stringify({ closure: [item({ display_type: "CLOSURE_ENTRY_EXIT" })] }),
      AUTOBAHN_SOURCE,
      "closure",
    );
    expect(closure).toMatchObject({ type: "road_closure", category: "incident", isPlanned: false });
    expect(closure!.situation?.classification).toEqual({
      kind: "closure",
      type: "closure",
      subtype: "ramp",
    });

    const [warning] = parseAutobahn(
      JSON.stringify({ warning: [item({ display_type: "WARNING" })] }),
      AUTOBAHN_SOURCE,
      "warning",
    );
    expect(warning).toMatchObject({ type: "hazard", category: "conditions" });
    expect(warning!.situation?.classification).toBeUndefined();
  });

  it("classifies a closure located on a slip road as a ramp closure", () => {
    const located = (line: string) =>
      parseAutobahn(
        JSON.stringify({
          closure: [
            item({
              display_type: "CLOSURE",
              description: ["Zeitraum dieser Bauphase:", "Beginn: 01.10.26 um 00:00 Uhr", "", line],
            }),
          ],
        }),
        AUTOBAHN_SOURCE,
        "closure",
      )[0]!.situation?.classification;
    const ramp = { kind: "closure", type: "closure", subtype: "ramp" };
    // The A44 -> A57 connector at AK Meerbusch, as the live record words it.
    expect(
      located(
        "Von A44: Düsseldorf -> Mönchengladbach, 0.6 km vor AK Meerbusch, aus Richtung Lank-Latum; in A44: AK Meerbusch auf die A57 in Richtung Krefeld; nach A57: Köln -> Krefeld, 1.8 km vor Geismühle, aus Richtung Meerbusch",
      ),
    ).toEqual(ramp);
    expect(located("Abfahrt von der A4: AS Gummersbach (aus Richtung Morkepütz)")).toEqual(ramp);
    expect(located("Auffahrt auf die A57: AK Meerbusch (aus Richtung Bovert)")).toEqual(ramp);
    expect(
      located(
        "Von Auffahrt auf die A111: AS Kurt-Schumacher-Platz (aus Richtung Eichborndamm) nach A111: Charlottenburg -> Dreieck Oranienburg, zwischen AS Kurt-Schumacher-Platz und 1.3 km vor AS Holzhauser Straße",
      ),
    ).toEqual(ramp);
    expect(
      located(
        "Von A49: Gießen -> Kassel, zwischen 1.1 km hinter AS Felsberg und Holzhausen nach Abfahrt von der A49: AS Edermünde (aus Richtung Felsberg)",
      ),
    ).toEqual(ramp);
    // A closure of the carriageway between two junctions stays a road closure,
    // and so does one whose prose only mentions a ramp further on.
    const road = { kind: "closure", type: "closure" };
    expect(
      located(
        "A8: München -> Salzburg, zwischen 1.3 km hinter AD Inntal und 0.2 km vor AS Rohrdorf",
      ),
    ).toEqual(road);
    expect(located("Umleitung: ab der Abfahrt von der A8 der U12 folgen")).toEqual(road);
  });

  it("classifies an entry/exit closure located on a carriageway as a road closure", () => {
    const located = (...lines: string[]) =>
      parseAutobahn(
        JSON.stringify({
          closure: [
            item({
              display_type: "CLOSURE_ENTRY_EXIT",
              description: [
                "Zeitraum dieser Bauphase:",
                "Beginn: 06.11.26 um 21:00 Uhr",
                "",
                ...lines,
              ],
            }),
          ],
        }),
        AUTOBAHN_SOURCE,
        "closure",
      )[0]!.situation?.classification;
    const road = { kind: "closure", type: "closure" };
    // Parts of the A1/A61 night closure at AK Bliesheim, as the live records word them.
    expect(
      located("A61: Koblenz -> Mönchengladbach, zwischen AK Bliesheim und 3.4 km vor AS Erftstadt"),
    ).toEqual(road);
    expect(located("A1: km 437.90 --> km 441.70")).toEqual(road);
    expect(
      located(
        "Von A38: Halle -> Leipzig, zwischen 5.4 km hinter AS Neue Harth und AK Leipzig-Süd nach A38: Halle -> Leipzig, zwischen AK Leipzig-Süd und AS Leipzig-Südost",
      ),
    ).toEqual(road);
    // A slip road named anywhere, a span from another road, or no location
    // line at all leaves the source's type standing.
    const ramp = { kind: "closure", type: "closure", subtype: "ramp" };
    expect(
      located(
        "Von Auffahrt auf die A61: AK Bliesheim (aus Richtung Weilerswist) nach A61: Koblenz -> Mönchengladbach, zwischen AK Bliesheim und 3.8 km vor AS Erftstadt",
      ),
    ).toEqual(ramp);
    expect(
      located(
        "Von K1 (Deichstraße) nach A31: Emden -> Meppen, zwischen AS Leer-Nord und 0.1 km vor AS Leer-Ost",
      ),
    ).toEqual(ramp);
    expect(located("B1")).toEqual(ramp);
    expect(located()).toEqual(ramp);
  });

  it("says which slip road a location line places the item on", () => {
    const carriagewayOf = (...lines: string[]) =>
      parseAutobahn(
        JSON.stringify({
          closure: [item({ display_type: "CLOSURE_ENTRY_EXIT", description: lines })],
        }),
        AUTOBAHN_SOURCE,
        "closure",
      )[0]!.roads?.[0]?.carriageway;
    expect(carriagewayOf("Abfahrt von der A5: AK Nordwestkreuz Frankfurt am Main")).toBe("exit");
    expect(
      carriagewayOf(
        "Von A14: Leipzig -> Halle, zwischen 2.0 km hinter Birkenwald und AS Schkeuditz nach Abfahrt von der A14: AS Leipzig-Nord (aus Richtung Birkenwald)",
      ),
    ).toBe("exit");
    expect(
      carriagewayOf(
        "Von Auffahrt auf die A111: AS Kurt-Schumacher-Platz (aus Richtung Eichborndamm) nach A111: Charlottenburg -> Dreieck Oranienburg, zwischen AS Kurt-Schumacher-Platz und 1.3 km vor AS Holzhauser Straße",
      ),
    ).toBe("entry");
    expect(
      carriagewayOf(
        "Von A44: Düsseldorf -> Mönchengladbach, 0.6 km vor AK Meerbusch; in A44: AK Meerbusch auf die A57 in Richtung Krefeld; nach A57: Köln -> Krefeld",
      ),
    ).toBe("connector");
    // A line from one ramp to another, lines that disagree, or a carriageway line say none.
    expect(
      carriagewayOf(
        "Von Auffahrt auf die A3: AS Mettmann nach Abfahrt von der A3: AS Ratingen-Ost",
      ),
    ).toBeUndefined();
    expect(
      carriagewayOf("Abfahrt von der A3: AS Mettmann", "Auffahrt auf die A3: AS Mettmann"),
    ).toBeUndefined();
    expect(
      carriagewayOf("A3: Oberhausen -> Köln, zwischen AS Mettmann und AS Hilden"),
    ).toBeUndefined();
  });

  it("leaves roadworks on a slip road classified as roadworks", () => {
    const [works] = parseAutobahn(
      JSON.stringify({
        roadworks: [
          item({
            display_type: "ROADWORKS",
            description: ["Abfahrt von der A57: AK Meerbusch (aus Richtung Geismühle)"],
          }),
        ],
      }),
      AUTOBAHN_SOURCE,
      "roadworks",
    );
    expect(works!.situation?.classification).toEqual({ kind: "roadworks", type: "works" });
  });

  it("classifies a traffic-flow warning as congestion of its abnormal traffic type", () => {
    const [flow] = parseAutobahn(
      JSON.stringify({
        warning: [item({ display_type: "WARNING", abnormalTrafficType: "QUEUING_TRAFFIC" })],
      }),
      AUTOBAHN_SOURCE,
      "warning",
    );
    expect(flow!.type).toBe("congestion");
    expect(flow!.situation?.classification).toEqual({
      kind: "congestion",
      type: "congestion",
      subtype: "queuing",
    });
  });
});

describe("parseAutobahn — road extraction from title", () => {
  it("extracts the autobahn designation from the title into roads[]", () => {
    const events = parseWarnings();
    const withRoad = events.find((e) => e.roads.length > 0);
    expect(withRoad).toBeDefined();
    expect(withRoad!.roads[0]!.ref).toMatch(/^A\d/);
  });

  it("parses the road from a synthetic 'A3 | segment' title", () => {
    const json = JSON.stringify({
      warning: [
        {
          identifier: "w1",
          title: "A3 | Köln-Ost - Leverkusen",
          subtitle: "Köln -> Leverkusen",
          coordinate: { lat: "50.9", long: "7.0" },
        },
      ],
    });
    const [ev] = parseAutobahn(json, AUTOBAHN_SOURCE, "warning");
    expect(ev!.roads[0]).toEqual({ name: "A3", ref: "A3" });
  });
});

describe("parseAutobahn — extended fields", () => {
  it("maps routeRecommendation→detour, future→isForecast, and preserves the raw item", () => {
    const json = JSON.stringify({
      warning: [
        {
          identifier: "w9",
          title: "A8 | München-Ost",
          future: true,
          routeRecommendation: ["Use A99"],
          coordinate: { lat: "48.1", long: "11.5" },
        },
      ],
    });
    const [ev] = parseAutobahn(json, AUTOBAHN_SOURCE, "warning");
    expect(ev!.detour).toBe("Use A99");
    expect(ev!.isForecast).toBe(true);
    expect(ev!.sourceRaw?.["identifier"]).toBe("w9");
  });
});

describe("parseAutobahn — delaySeconds from congestion delayTimeValue", () => {
  it("converts the minute-valued delayTimeValue to delaySeconds on the congestion path", () => {
    const events = parseWarnings();
    const flowItem = events.find((ev) =>
      ev.id.includes("INRIX--vi-avl.2026-06-22_18-23-00-000_001.de0"),
    );
    expect(flowItem).toBeDefined();
    expect(flowItem!.type).toBe("congestion");
    expect(flowItem!.delaySeconds).toBe(18 * 60);
  });

  it("leaves delaySeconds undefined when delayTimeValue is absent", () => {
    const feed = {
      warning: [
        {
          identifier: "no-delay",
          title: "A1 | Test",
          averageSpeed: "20",
          coordinate: { lat: 50.0, long: 7.0 },
          description: ["Stau"],
        },
      ],
    };
    const [ev] = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "warning");
    expect(ev!.type).toBe("congestion");
    expect(ev!.delaySeconds).toBeUndefined();
  });

  it("ignores non-finite or non-positive delayTimeValue", () => {
    const feed = {
      warning: [
        {
          identifier: "bad-delay",
          title: "A1 | Test",
          delayTimeValue: "n/a",
          coordinate: { lat: 50.0, long: 7.0 },
          description: ["Stau"],
        },
        {
          identifier: "zero-delay",
          title: "A2 | Test",
          delayTimeValue: "0",
          coordinate: { lat: 51.0, long: 8.0 },
          description: ["Stau"],
        },
      ],
    };
    const events = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "warning");
    const bad = events.find((ev) => ev.id.includes("bad-delay"));
    const zero = events.find((ev) => ev.id.includes("zero-delay"));
    expect(bad!.delaySeconds).toBeUndefined();
    expect(zero!.delaySeconds).toBeUndefined();
  });
});

describe("parseAutobahn — structured validity (Europe/Berlin)", () => {
  it("reuses the Berlin formatter but resolves each side of the DST change separately", () => {
    const start = (date: string) => {
      const item = {
        identifier: "dst",
        coordinate: { lat: 50.8, long: 6.5 },
        startTimestamp: `${date} 10:00`,
      };
      return parseAutobahn(JSON.stringify({ warning: [item] }), AUTOBAHN_SOURCE, "warning")[0]!
        .validFrom;
    };
    expect(start("28.03.2026")).toBe("2026-03-28T09:00:00.000Z");
    const formatters = vi.spyOn(Intl, "DateTimeFormat");
    try {
      expect(start("29.03.2026")).toBe("2026-03-29T08:00:00.000Z");
      expect(start("invalid")).toBeNull();
      expect(start("28.03.2026")).toBe("2026-03-28T09:00:00.000Z");
      expect(formatters).not.toHaveBeenCalled();
    } finally {
      formatters.mockRestore();
    }
  });

  it("parses 'Ende: DD.MM.YY um HH:MM Uhr' into validTo as a Berlin-local instant (CEST → -02:00)", () => {
    const feed = {
      warning: [
        {
          identifier: "ende-test",
          title: "A4 | Köln - Aachen",
          coordinate: { lat: 50.8, long: 6.5 },
          description: [
            "Baustelle",
            "Beginn: 22.06.26 um 08:00 Uhr",
            "Ende: 06.07.26 um 05:00 Uhr",
          ],
        },
      ],
    };
    const [ev] = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "warning");
    // 06.07.26 05:00 CEST == 03:00Z (not 05:00Z).
    expect(ev!.validTo).toBe("2026-07-06T03:00:00.000Z");
    expect(ev!.schedule).toBeUndefined();
  });

  it("prefers structured startTimestamp for validFrom, falling back to 'Beginn:' prose (Berlin)", () => {
    const feed = {
      warning: [
        {
          identifier: "start-structured",
          title: "A4 | Köln - Aachen",
          coordinate: { lat: 50.8, long: 6.5 },
          startTimestamp: "2026-07-10T22:00:00+02:00",
          description: ["Beginn: 10.07.26 um 18:00 Uhr"],
        },
        {
          identifier: "start-prose-only",
          title: "A3 | Köln - Frankfurt",
          coordinate: { lat: 50.6, long: 7.2 },
          description: ["Beginn: 22.06.26 um 08:00 Uhr"],
        },
      ],
    };
    const events = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "warning");
    const structured = events.find((e) => e.id.includes("start-structured"));
    const prose = events.find((e) => e.id.includes("start-prose-only"));
    expect(structured!.validFrom).toBe("2026-07-10T20:00:00.000Z");
    // 22.06.26 08:00 CEST == 06:00Z.
    expect(prose!.validFrom).toBe("2026-06-22T06:00:00.000Z");
  });

  it("collapses a recurring nightly closure list into a schedule window + outer bounds", () => {
    const feed = {
      closure: [
        {
          identifier: "nightly",
          title: "A4 | Köln-Merheim - Untereschbach",
          coordinate: { lat: 50.95, long: 7.1 },
          description: [
            "Die Baustelle ist zu folgenden Zeiträumen gültig:",
            "29.06.26 20:00 bis zum 30.06.26 05:00 Uhr.",
            "30.06.26 20:00 bis zum 01.07.26 05:00 Uhr.",
            "01.07.26 20:00 bis zum 02.07.26 05:00 Uhr.",
            "(Ende der Gesamtmaßnahme: 10.07.26)",
          ],
        },
      ],
    };
    const [ev] = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "closure");
    // One recurrence window: nightly 20:00–05:00 (Europe/Berlin) over the span.
    expect(ev!.schedule).toEqual([
      {
        repeatFrequency: "P1D",
        startDate: "2026-06-29",
        endDate: "2026-07-01",
        startTime: "20:00",
        endTime: "05:00",
        duration: "PT9H",
        scheduleTimezone: "Europe/Berlin",
      },
    ]);
    // Outer bounds: first window start … last window end (Berlin → UTC).
    expect(ev!.validFrom).toBe("2026-06-29T18:00:00.000Z");
    expect(ev!.validTo).toBe("2026-07-02T03:00:00.000Z");
  });

  it("collapses a same-day 'von HH:MM bis HH:MM' daytime list into a schedule", () => {
    const feed = {
      closure: [
        {
          identifier: "daytime",
          title: "A61 von Bergheim (AS) Sperrung einer Anschlussstelle",
          coordinate: { lat: 50.95, long: 6.65 },
          description: [
            "Die Baustelle ist zu folgenden Zeiträumen gültig:",
            "01.07.26 von 09:00 bis 15:00 Uhr",
            "02.07.26 von 09:00 bis 15:00 Uhr",
            "(Ende der Gesamtmaßnahme: 02.07.26)",
          ],
        },
      ],
    };
    const [ev] = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "closure");
    expect(ev!.schedule).toEqual([
      {
        repeatFrequency: "P1D",
        startDate: "2026-07-01",
        endDate: "2026-07-02",
        startTime: "09:00",
        endTime: "15:00",
        duration: "PT6H",
        scheduleTimezone: "Europe/Berlin",
      },
    ]);
    // 09:00 CEST → 07:00Z; 15:00 CEST → 13:00Z.
    expect(ev!.validFrom).toBe("2026-07-01T07:00:00.000Z");
    expect(ev!.validTo).toBe("2026-07-02T13:00:00.000Z");
  });

  it("treats a continuous multi-day span ('00:00 Uhr bis zum … 24:00 Uhr') as bounds, not a daily schedule", () => {
    const feed = {
      closure: [
        {
          identifier: "continuous",
          title: "A7 | Hammelburg - Saalebrücke",
          coordinate: { lat: 50.1, long: 9.9 },
          description: [
            "Die Baustelle ist zu folgenden Zeiträumen gültig:",
            "01.01.26 00:00 Uhr bis zum 31.12.26 24:00 Uhr.",
            "(Ende der Gesamtmaßnahme: 31.12.26)",
          ],
        },
      ],
    };
    const [ev] = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "closure");
    // A ≥24h span is continuous → validFrom/validTo set, NO misleading schedule.
    expect(ev!.schedule).toBeUndefined();
    expect(ev!.validFrom).toBe("2025-12-31T23:00:00.000Z"); // 01.01.26 00:00 CET
    expect(ev!.validTo).toBe("2026-12-31T23:00:00.000Z"); // 31.12.26 24:00 CET
  });

  it("leaves validTo null and schedule unset when no end-time prose is present", () => {
    const feed = {
      warning: [
        {
          identifier: "no-ende",
          title: "A4 | Köln - Aachen",
          coordinate: { lat: 50.8, long: 6.5 },
          description: ["Baustelle", "Beginn: 22.06.26 um 08:00 Uhr"],
        },
      ],
    };
    const [ev] = parseAutobahn(JSON.stringify(feed), AUTOBAHN_SOURCE, "warning");
    expect(ev!.validTo).toBeNull();
    expect(ev!.schedule).toBeUndefined();
  });
});

describe("parseAutobahn — restrictions from prose", () => {
  function restrictions(identifier: string, description: string[]) {
    const item = {
      identifier,
      title: "A4 | Köln - Aachen",
      coordinate: { lat: 50.8, long: 6.5 },
      description,
    };
    const [event] = parseAutobahn(JSON.stringify({ warning: [item] }), AUTOBAHN_SOURCE, "warning");
    return event!.restrictions;
  }

  it("parses 'Durchfahrtsbreite: N m' into a width restriction (dot decimal)", () => {
    const result = restrictions("width-dot", ["Baustelle", "Durchfahrtsbreite: 3.25 m"]);
    expect(result).toEqual([{ type: "width", value: 3.25, unit: "m" }]);
  });

  it("parses width with a comma decimal", () => {
    const result = restrictions("width-comma", ["Durchfahrtsbreite: 2,75 m"]);
    expect(result).toEqual([{ type: "width", value: 2.75, unit: "m" }]);
  });

  it("parses 'Durchfahrtshöhe' (and the 'Durchfahrtshoehe' spelling) into a height restriction", () => {
    const umlaut = restrictions("height-umlaut", ["Durchfahrtshöhe: 3,8 m"]);
    const ascii = restrictions("height-ascii", ["Durchfahrtshoehe: 4.0 m"]);
    expect(umlaut).toEqual([{ type: "height", value: 3.8, unit: "m" }]);
    expect(ascii).toEqual([{ type: "height", value: 4.0, unit: "m" }]);
  });

  it("emits both width and height restrictions when both are present", () => {
    const result = restrictions("width-and-height", [
      "Durchfahrtsbreite: 3.0 m",
      "Durchfahrtshöhe: 3,5 m",
    ]);
    expect(result).toEqual([
      { type: "width", value: 3.0, unit: "m" },
      { type: "height", value: 3.5, unit: "m" },
    ]);
  });

  it("leaves restrictions undefined when no dimension prose is present", () => {
    const result = restrictions("no-restriction", ["Baustelle"]);
    expect(result).toBeUndefined();
  });
});

describe("parseAutobahn — every traffic lane closed beside a hard shoulder", () => {
  it("counts the closed lanes and says the open one is the shoulder, without a closure", () => {
    const feed = testFeed("de-autobahn-events", { format: "autobahn" });
    const effectsOf = (symbols: string[]) => {
      const item = {
        identifier: "AB-1",
        title: "A1 | Nord - Süd",
        isBlocked: "false",
        display_type: "CLOSURE",
        coordinate: { lat: 51.5, long: 7.5 },
        impact: { symbols },
      };
      return parseEvents(feed, [Buffer.from(JSON.stringify({ closure: [item] }))]).situations[0]![
        "effects"
      ];
    };
    expect(effectsOf(["CLOSED", "CLOSED"])).toMatchObject([{ kind: "closure" }]);
    // Traffic may be led over the shoulder: the diagram does not say.
    expect(effectsOf(["CLOSED", "CLOSED", "SEPARATE", "BREAKDOWN_LANE"])).toMatchObject([
      {
        kind: "lane_restriction",
        vehicleImpact: "some_lanes_closed",
        lanesClosed: 2,
        lanes: [
          { index: 1, status: "closed" },
          { index: 2, status: "closed" },
          { index: 3, status: "open", type: "hard_shoulder" },
        ],
      },
    ]);
  });
});

describe("parseAutobahn — a start without an offset", () => {
  it.each(["UTC", "America/Los_Angeles"])("is German local time on a host in %s", (host) => {
    vi.stubEnv("TZ", host);
    try {
      const startOf = (startTimestamp: string) =>
        parseAutobahn(
          JSON.stringify({
            closure: [{ identifier: "1", coordinate: { lat: 52, long: 7 }, startTimestamp }],
          }),
          AUTOBAHN_SOURCE,
          "closure",
        )[0]!.validFrom;
      expect(startOf("2026-11-10T12:00:00")).toBe("2026-11-10T11:00:00.000Z");
      expect(startOf("2026-07-10T12:00:00")).toBe("2026-07-10T10:00:00.000Z");
      expect(startOf("2026-11-10T12:00:00-05:00")).toBe("2026-11-10T17:00:00.000Z");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
