import {
  __resetSkips,
  createFetchState,
  drainSkipped,
  type FeedPayloads,
  fetchEndpoint,
  type ParseOutput,
  type RecordDraft,
} from "@openconditions/ingest-framework";
import type { MultiPolygon, Polygon, Position } from "geojson";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CapAlert } from "../cap/types.js";
import { HR_NUTS3, type HrCountySnapshot } from "../formats/hr-counties.js";
import { readMeteoAlarm } from "../formats/meteoalarm.js";
import {
  aliasIndex,
  type MeteoAlarmAliasSnapshot,
  readMeteoAlarmAliasCsv,
} from "../formats/meteoalarm-aliases.js";
import hrCountySnapshot from "../formats/snapshots/hr-counties.json" with { type: "json" };
import aliasSnapshot from "../formats/snapshots/meteoalarm-aliases.json" with { type: "json" };
import { pointInRing } from "../geometry.js";
import {
  catalogFeed,
  fixture,
  meteoalarmFeed,
  parseContext,
  yellowIreland,
} from "./helpers/hazards-feed.js";
import { hazardsReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";

beforeEach(() => __resetSkips());

const meteoalarm = hazardsReaders["meteoalarm"]!;
const feed = meteoalarmFeed();
const parse = (payloads: FeedPayloads, at: string): ParseOutput =>
  meteoalarm.parse(feed, payloads, parseContext(at, 120));

/** Polls while the captures were current. */
const AUSTRIA_AT = "2026-10-05T06:50:00Z";
const CROATIA_AT = "2026-10-13T08:00:00Z";
const NOW = "2026-10-08T15:00:00Z";
const FIT_AT = "2026-09-25T22:00:00Z";
const geocodes = () => [fixture("meteoalarm-geocodes.json")];

const kind = (s: RecordDraft) => [s["type"], s["subtype"]].filter(Boolean).join(".");
const locationOf = (s: RecordDraft) =>
  s["location"] as {
    geometry: { type: string; coordinates: unknown[] } | null;
    geometryOrigin: string;
    extent: string;
    fuzziness: string;
    admin?: { country: string; geocodes: { scheme: string; code: string }[] };
    locationTable?: Record<string, unknown>;
  };

/** Places in and around Zagreb, to tell the City of Zagreb from the counties about it. */
const ZAGREB: Position = [15.977, 45.813];
const VELIKA_GORICA: Position = [16.075, 45.712];
const RIJEKA: Position = [14.442, 45.327];

/** Whether a situation's polygon or multi-polygon holds a position (holes aside). */
const covers = (s: RecordDraft, at: Position): boolean => {
  const g = locationOf(s).geometry as Polygon | MultiPolygon | null;
  if (g === null) return false;
  const polygons = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
  return polygons.some((p) => pointInRing(at, p[0]!));
};
const json = (name: string) =>
  JSON.parse(fixture(name).toString("utf8")) as Record<string, unknown>;
const buffer = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("the meteoalarm format over the captured feeds", () => {
  test("a scalar profile code cannot abort another country's warning or claim a CAP-CP profile", () => {
    const [first, second] = readMeteoAlarm(fixture("meteoalarm-austria.json"));
    const warnings = [
      { alert: { ...first, code: ["profile:CAP-CP:1.0"] } },
      { alert: { ...second, identifier: "x", code: "profile:CAP-CP:1.0" } },
      { alert: { ...second, identifier: "y", code: ["profile:CAP-CP:1.0"] } },
    ];
    const out = parse({ alerts: [buffer({ warnings })] }, AUSTRIA_AT);
    expect(out.situations.map((s) => locationOf(s).admin?.country)).toEqual([
      "AT",
      undefined,
      "CA",
    ]);
    expect(out.records).toMatchObject({ inputCount: 3, accepted: 3 });
    expect(drainSkipped(feed.id)).toEqual({ unknown_value: 1 });
  });

  test("untrusted JSON zones cannot add NWS references or abort sibling warnings", () => {
    const alerts = readMeteoAlarm(fixture("meteoalarm-austria.json"));
    const area = alerts[1]!.info![0]!.area![0]!;
    Object.assign(area, { zones: [42, "fire/FLZ019"] });
    const out = parse(
      { alerts: [buffer({ warnings: alerts.map((alert) => ({ alert })) })] },
      AUSTRIA_AT,
    );
    expect(out.records).toMatchObject({ inputCount: 2, accepted: 2 });
    expect(out.situations[1]).not.toHaveProperty("location.external");
    expect(drainSkipped(feed.id)).toEqual({ unknown_value: 1 });
    expect(sealFailures(out.situations)).toEqual([]);
  });

  test("Austria: an EMMA region takes the geocode file's shape, derived; the update names its warning", () => {
    const out = parse(
      { alerts: [fixture("meteoalarm-austria.json")], geocodes: geocodes() },
      AUSTRIA_AT,
    );
    expect(sealFailures(out.situations)).toEqual([]);
    expect(out.situations.map(kind)).toEqual(["thunderstorm", "thunderstorm"]);
    const [dornbirn, feldkirch] = out.situations as [RecordDraft, RecordDraft];
    expect(locationOf(dornbirn)).toMatchObject({
      geometryOrigin: "derived",
      extent: "area",
      admin: { country: "AT", geocodes: [{ scheme: "emma_id", code: "AT803" }] },
    });
    expect(locationOf(dornbirn).geometry!.type).toBe("Polygon");
    expect(locationOf(feldkirch).admin!.geocodes).toEqual([{ scheme: "emma_id", code: "AT804" }]);
    expect(dornbirn).toMatchObject({
      groupId: "2.49.0.0.40.0.AT.-20261005083327_ATNT_803",
      relations: [
        {
          relation: "update_of",
          ref: {
            class: "situation",
            id: "oc:situation:eu-meteoalarm-alerts:2.49.0.0.40.0.AT.-20261005083327_ATNT_803",
          },
        },
      ],
    });
    expect(out.records).toMatchObject({ inputCount: 2, accepted: 2, terminal: 0 });
  });

  test("Austria without the geocode file: the codes alone, no geometry", () => {
    const out = parse({ alerts: [fixture("meteoalarm-austria.json")] }, AUSTRIA_AT);
    expect(out.situations).toHaveLength(2);
    expect(locationOf(out.situations[0]!)).toMatchObject({
      geometry: null,
      geometryOrigin: "none",
      admin: { country: "AT", geocodes: [{ scheme: "emma_id", code: "AT803" }] },
    });
  });

  test("Switzerland: an inline polygon is the source's, in every language the warning carries", () => {
    const out = parse(
      { alerts: [fixture("meteoalarm-switzerland.json")], geocodes: geocodes() },
      NOW,
    );
    expect(sealFailures(out.situations)).toEqual([]);
    expect(out.situations).toHaveLength(1);
    const [warning] = out.situations as [RecordDraft];
    expect(locationOf(warning)).toMatchObject({
      geometryOrigin: "source",
      admin: { country: "CH" },
    });
    expect(locationOf(warning).geometry!.type).toBe("Polygon");
    const event = (warning["details"] as { cap: { event: { lang: string }[] } }).cap.event;
    expect(event.map((t) => t.lang)).toEqual(["en", "de", "fr", "it", "rm"]);
    const details = (warning["details"] as { cap: Record<string, unknown> }).cap;
    expect(details).toMatchObject({ altitudeFt: 0, ceilingFt: 3000 });
    // The hub repeats the message type as its incident list, which names no incident.
    expect(details).not.toHaveProperty("incidents");
  });

  test("France: a NUTS3 area takes the shape of the EMMA region MeteoAlarm's aliases name", () => {
    const out = parse({ alerts: [fixture("meteoalarm-france.json")], geocodes: geocodes() }, NOW);
    expect(sealFailures(out.situations)).toEqual([]);
    const [coast, alps] = out.situations as [RecordDraft, RecordDraft];
    // FR815 is FR006, Pyrénées-Orientales; the other regions are not in the trimmed file.
    expect(locationOf(coast)).toMatchObject({
      geometryOrigin: "derived",
      admin: { country: "FR" },
    });
    expect(locationOf(coast).geometry!.type).toBe("Polygon");
    expect(locationOf(coast).admin!.geocodes).toContainEqual({ scheme: "nuts", code: "FR815" });
    // FR822 is FR033, which the trimmed file lacks: the code alone.
    expect(locationOf(alps)).toMatchObject({ geometry: null, geometryOrigin: "none" });
  });

  test("France without the geocode file: NUTS3 areas keep their geocodes and no geometry", () => {
    const out = parse({ alerts: [fixture("meteoalarm-france.json")] }, NOW);
    expect(sealFailures(out.situations)).toEqual([]);
    expect(out.situations).toHaveLength(2);
    for (const s of out.situations) {
      expect(locationOf(s)).toMatchObject({
        geometry: null,
        geometryOrigin: "none",
        extent: "area",
        admin: { country: "FR" },
      });
      for (const g of locationOf(s).admin!.geocodes) {
        expect(g).toEqual({ scheme: "nuts", code: expect.stringMatching(/^FR\d{3}$/) });
      }
    }
  });

  test("Ireland: the FIPS 10-4 region codes are fips10_4, not the US scheme, and reach IE006", () => {
    const out = parse({ alerts: [buffer(yellowIreland())], geocodes: geocodes() }, NOW);
    expect(sealFailures(out.situations)).toEqual([]);
    const [warning] = out.situations as [RecordDraft];
    // EI26 is IE006, the one Irish region in the trimmed file.
    expect(locationOf(warning)).toMatchObject({
      geometryOrigin: "derived",
      fuzziness: "extent_unknown",
      admin: { country: "IE" },
    });
    const schemes = locationOf(warning).admin!.geocodes;
    expect(schemes.length).toBeGreaterThan(1);
    expect(schemes.every((g) => g.scheme === "fips10_4" && /^EI\d{2}$/.test(g.code))).toBe(true);
    expect(schemes).toContainEqual({ scheme: "fips10_4", code: "EI01" });
  });

  test("Czechia: CISORP codes are cisorp; the EMMA regions the file has give the shape", () => {
    const out = parse({ alerts: [fixture("meteoalarm-czechia.json")], geocodes: geocodes() }, NOW);
    expect(sealFailures(out.situations)).toEqual([]);
    expect(out.situations).toHaveLength(2);
    const [first] = out.situations as [RecordDraft];
    const found = locationOf(first).admin!;
    expect(found.country).toBe("CZ");
    expect(found.geocodes).toContainEqual({ scheme: "cisorp", code: "3104" });
    expect(found.geocodes).toContainEqual({ scheme: "emma_id", code: "CZ03104" });
    // The trimmed file holds CZ03104 but not CZ03105, which the warning names too.
    expect(locationOf(first)).toMatchObject({
      geometryOrigin: "derived",
      fuzziness: "extent_unknown",
    });
    const without = parse({ alerts: [fixture("meteoalarm-czechia.json")] }, NOW);
    expect(locationOf(without.situations[0]!).geometry).toBeNull();
  });

  test("Croatia: a NUTS3 area neither MeteoAlarm file knows takes DGU's county outline, credited", () => {
    const out = parse(
      { alerts: [fixture("meteoalarm-croatia.json")], geocodes: geocodes() },
      CROATIA_AT,
    );
    expect(sealFailures(out.situations)).toEqual([]);
    const [county, city] = out.situations as [RecordDraft, RecordDraft];
    const credit = {
      ref: "DGU Upravne jedinice INSPIRE",
      version: "2026-10-11",
      license: "LicenseRef-OD-HR",
      attribution: expect.stringContaining("Državna geodetska uprava"),
    };
    expect(locationOf(city)).toMatchObject({
      geometryOrigin: "derived",
      extent: "area",
      fuzziness: "exact",
      admin: {
        country: "HR",
        geocodes: [
          { scheme: "emma_id", code: "HR031" },
          { scheme: "nuts", code: "HR050" },
        ],
      },
      locationTable: credit,
    });
    // EMMA HR031 is Zagreb, while NUTS3 HR031 is Primorje-Gorski Kotar: the
    // outline follows the NUTS3 code, so it holds Zagreb and not Rijeka.
    expect(covers(city, ZAGREB)).toBe(true);
    expect(covers(city, RIJEKA)).toBe(false);
    expect(locationOf(county)).toMatchObject({
      geometryOrigin: "derived",
      admin: {
        geocodes: [
          { scheme: "emma_id", code: "HR011" },
          { scheme: "nuts", code: "HR065" },
        ],
      },
      locationTable: credit,
    });
    expect(covers(county, VELIKA_GORICA)).toBe(true);
    expect(covers(county, ZAGREB)).toBe(false);
  });

  test("a shape from MeteoAlarm's own files carries no third-party credit", () => {
    const out = parse(
      { alerts: [fixture("meteoalarm-austria.json")], geocodes: geocodes() },
      AUSTRIA_AT,
    );
    expect(locationOf(out.situations[0]!)).toMatchObject({
      geometryOrigin: "derived",
      fuzziness: "exact",
    });
    expect(locationOf(out.situations[0]!).locationTable).toBeUndefined();
  });

  test("the fit capture: France and Norway, an all-clear that names no area, and Spain's green level", () => {
    const out = parse({ alerts: [fixture("meteoalarm-warnings.json")] }, FIT_AT);
    expect(sealFailures(out.situations)).toEqual([]);
    expect(out.situations.map(kind)).toEqual(["flood.rain", "flood.rain", "flood", "wind"]);
    expect(out.situations.map((s) => locationOf(s).admin?.country)).toEqual([
      "FR",
      undefined,
      "FR",
      "NO",
    ]);
    const allClear = out.situations[1]!;
    expect(allClear["location"]).toEqual({
      geometry: null,
      extent: "none",
      geometryOrigin: "none",
      fuzziness: "extent_unknown",
    });
    expect(allClear["validity"]).toEqual({
      status: "ended",
      start: "2026-09-30T22:00:00+02:00",
      end: "2026-09-30T22:00:00+02:00",
      endedReason: "source_ended",
    });
    expect(locationOf(out.situations[2]!)).toMatchObject({
      geometry: null,
      admin: {
        country: "FR",
        geocodes: [
          { scheme: "nuts", code: expect.stringMatching(/^FR/) },
          { scheme: "nuts", code: expect.stringMatching(/^FR/) },
        ],
      },
    });
  });
});

describe("the meteoalarm format: serving window", () => {
  const instant = (value: unknown) => Date.parse(String(value));
  const warnings = [
    ["meteoalarm-austria.json", AUSTRIA_AT],
    ["meteoalarm-switzerland.json", NOW],
    ["meteoalarm-france.json", NOW],
    ["meteoalarm-czechia.json", NOW],
  ] as const;

  test.each(warnings)("%s: freshness.expiresAt is min(expires, fetchedAt + 300 s)", (name, at) => {
    const out = parse({ alerts: [fixture(name)], geocodes: geocodes() }, at);
    expect(out.situations.length).toBeGreaterThan(0);
    for (const s of out.situations) {
      const expires = (s["validity"] as { end: string }).end;
      const freshness = s["freshness"] as { fetchedAt: string; expiresAt: string };
      expect(freshness.fetchedAt).toBe(at);
      expect(instant(freshness.expiresAt)).toBe(Math.min(instant(expires), instant(at) + 300_000));
    }
  });

  test("a warning that expires within the window keeps its own expiry; a longer one is cut to five minutes", () => {
    const france = json("meteoalarm-france.json") as { warnings: { alert: CapAlert }[] };
    const [first] = france.warnings as [{ alert: CapAlert }];
    const expires = first.alert.info![0]!.expires!;
    const near = new Date(Date.parse(expires) - 120_000).toISOString();
    const out = parse({ alerts: [fixture("meteoalarm-france.json")] }, near);
    const [soon] = out.situations as [RecordDraft];
    expect((soon["freshness"] as { expiresAt: string }).expiresAt).toBe(expires);
    const early = parse({ alerts: [fixture("meteoalarm-france.json")] }, NOW);
    expect((early.situations[0]!["freshness"] as { expiresAt: string }).expiresAt).toBe(
      "2026-10-08T15:05:00Z",
    );
  });

  test("a country's earlier answer counts from when it was given, beside those of this poll", () => {
    const [austria, france] = [
      fixture("meteoalarm-austria.json"),
      fixture("meteoalarm-france.json"),
    ];
    const earlier = "2026-10-08T14:58:00.000Z";
    const out = meteoalarm.parse(
      feed,
      { alerts: [austria, france] },
      {
        ...parseContext(NOW, 120),
        answeredAt: (body) => (body === france ? earlier : undefined),
      },
    );
    const freshness = (country: string) =>
      out.situations
        .filter((s) => locationOf(s).admin?.country === country)
        .map((s) => s["freshness"] as { fetchedAt: string; expiresAt: string });
    expect(freshness("FR").length).toBeGreaterThan(0);
    for (const fr of freshness("FR")) {
      expect(fr.fetchedAt).toBe(earlier);
      expect(instant(fr.expiresAt)).toBe(instant(earlier) + 300_000);
    }
    for (const at of freshness("AT")) expect(at.fetchedAt).toBe(NOW);
  });

  test("a country's earlier answer says nothing any more five minutes after it was given", () => {
    const france = fixture("meteoalarm-france.json");
    const ireland = buffer(yellowIreland());
    const read = (answered: number) =>
      meteoalarm.parse(
        feed,
        { alerts: [ireland, france] },
        {
          ...parseContext(NOW, 120),
          answeredAt: (body) =>
            body === france ? new Date(Date.parse(NOW) - answered).toISOString() : undefined,
        },
      );
    const french = (out: ParseOutput) =>
      out.situations.filter((s) => locationOf(s).admin?.country === "FR").length;
    expect(french(read(299_000))).toBeGreaterThan(0);
    const out = read(300_000);
    expect(french(out)).toBe(0);
    expect(out.situations.length).toBeGreaterThan(0);
    const { uniqueCount, accepted, terminal } = out.records!;
    expect(accepted + terminal).toBe(uniqueCount);
    expect(out.unread).toBeUndefined();
  });

  test("a warning with no expiry is served for the window alone", () => {
    const ireland = yellowIreland();
    for (const info of ireland.warnings[0]!.alert.info!) delete info.expires;
    const out = parse({ alerts: [buffer(ireland)] }, NOW);
    expect((out.situations[0]!["freshness"] as { expiresAt: string }).expiresAt).toBe(
      "2026-10-08T15:05:00Z",
    );
  });
});

describe("the meteoalarm format: countries", () => {
  const COUNTRIES: [string, string][] = [
    ["20", "AD"],
    ["40", "AT"],
    ["56", "BE"],
    ["70", "BA"],
    ["100", "BG"],
    ["191", "HR"],
    ["196", "CY"],
    ["203", "CZ"],
    ["208", "DK"],
    ["233", "EE"],
    ["246", "FI"],
    ["250", "FR"],
    ["300", "GR"],
    ["348", "HU"],
    ["352", "IS"],
    ["372", "IE"],
    ["376", "IL"],
    ["380", "IT"],
    ["428", "LV"],
    ["440", "LT"],
    ["442", "LU"],
    ["470", "MT"],
    ["498", "MD"],
    ["499", "ME"],
    ["528", "NL"],
    ["578", "NO"],
    ["616", "PL"],
    ["620", "PT"],
    ["642", "RO"],
    ["688", "RS"],
    ["703", "SK"],
    ["705", "SI"],
    ["724", "ES"],
    ["752", "SE"],
    ["756", "CH"],
    ["804", "UA"],
    ["807", "MK"],
    ["826", "GB"],
  ];

  test("every country of the feed list is read from its identifier's ISO numeric code", () => {
    const ireland = yellowIreland();
    const [first] = ireland.warnings as [{ alert: CapAlert }];
    const out = parse(
      {
        alerts: [
          buffer({
            warnings: COUNTRIES.map(([numeric, iso]) => ({
              alert: { ...first.alert, identifier: `2.49.0.1.${numeric}.0.${iso}.1` },
            })),
          }),
        ],
      },
      NOW,
    );
    expect(out.situations.map((s) => locationOf(s).admin?.country)).toEqual(
      COUNTRIES.map(([, iso]) => iso),
    );
  });

  test("the numeric mappings cover the full catalog, including countries with no warnings", () => {
    const countries = catalogFeed("eu-meteoalarm-alerts").coverage.countries!;
    expect(COUNTRIES.map(([, iso]) => iso).sort()).toEqual([...countries].sort());
    expect(new Set(COUNTRIES.map(([n]) => n)).size).toBe(countries.length);
  });
});

describe("the meteoalarm format: shapes", () => {
  const austria = (geocodeFile: Buffer[]) =>
    parse({ alerts: [fixture("meteoalarm-austria.json")], geocodes: geocodeFile }, AUSTRIA_AT);

  test("the first shape for each code wins across files and each poll reads the current bytes", () => {
    const triangle = (lon: number) => ({
      type: "Polygon",
      coordinates: [
        [
          [lon, 47],
          [lon + 1, 47],
          [lon, 48],
          [lon, 47],
        ],
      ],
    });
    const west = triangle(9);
    const east = triangle(10);
    const first = buffer({ features: [{ properties: { code: "AT803" }, geometry: west }] });
    const second = buffer({
      features: ["AT803", "AT804"].map((code) => ({ properties: { code }, geometry: east })),
    });
    const files = [first, Buffer.from("not JSON"), second];
    const shapes = () => austria(files).situations.map((s) => locationOf(s).geometry);
    expect(shapes()).toEqual([west, east]);
    first.fill(32);
    expect(shapes()).toEqual([east, east]);
  });

  test("a region shape with a position out of range is skipped; that area keeps its code", () => {
    const file = json("meteoalarm-geocodes.json") as {
      features: { properties: { code: string }; geometry: { coordinates: number[][][] } }[];
    };
    const dornbirn = file.features.find((f) => f.properties.code === "AT803")!;
    dornbirn.geometry.coordinates[0]![1] = [200, 47];
    const out = austria([buffer(file)]);
    expect(out.situations).toHaveLength(2);
    expect(locationOf(out.situations[0]!)).toMatchObject({
      geometry: null,
      geometryOrigin: "none",
      admin: { geocodes: [{ scheme: "emma_id", code: "AT803" }] },
    });
    expect(locationOf(out.situations[1]!).geometryOrigin).toBe("derived");
  });

  test("a geocode file that does not read leaves every area with its code; the alerts publish", () => {
    for (const bad of [Buffer.from("<html>moved</html>"), buffer({ features: "none" })]) {
      const out = austria([bad]);
      expect(out.situations).toHaveLength(2);
      expect(locationOf(out.situations[0]!).geometry).toBeNull();
    }
  });

  test("a malformed geocode entry is skipped, never a parse failure", () => {
    // Constructed: entries the hub might write wrongly, beside the real ones.
    const alerts = json("meteoalarm-austria.json") as {
      warnings: { alert: { info: { area: { geocode: unknown[] }[] }[] } }[];
    };
    for (const info of alerts.warnings[0]!.alert.info) {
      info.area[0]!.geocode.push(null, 7, { valueName: "EMMA_ID", value: 123 }, { value: "AT804" });
    }
    const file = json("meteoalarm-geocodes.json") as {
      features: { properties: { code: string }; geometry: unknown }[];
    };
    const feldkirch = file.features.find((f) => f.properties.code === "AT804")!;
    feldkirch.geometry = { type: "Polygon", coordinates: "not a ring" };
    const out = parse({ alerts: [buffer(alerts)], geocodes: [buffer(file)] }, AUSTRIA_AT);
    expect(out.situations).toHaveLength(2);
    expect(out.rejected).toBeUndefined();
    expect(locationOf(out.situations[0]!)).toMatchObject({
      geometryOrigin: "derived",
      admin: { geocodes: [{ scheme: "emma_id", code: "AT803" }] },
    });
    expect(locationOf(out.situations[1]!)).toMatchObject({
      geometry: null,
      admin: { geocodes: [{ scheme: "emma_id", code: "AT804" }] },
    });
  });

  test("a region the file lacks has no shape", () => {
    const file = json("meteoalarm-geocodes.json") as {
      features: { properties: { code: string } }[];
    };
    file.features = file.features.filter((f) => f.properties.code !== "AT804");
    const out = austria([buffer(file)]);
    expect(locationOf(out.situations[0]!).geometryOrigin).toBe("derived");
    expect(locationOf(out.situations[1]!).geometry).toBeNull();
  });

  test("a region shape is simplified once, to 0.005 degrees", () => {
    const ring = Array.from({ length: 721 }, (_, i) => {
      const a = (Math.min(i, 720) * Math.PI) / 360;
      return [14 + 0.5 * Math.cos(a), 47 + 0.5 * Math.sin(a)];
    });
    const file = {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { code: "AT803", type: "EMMA_ID" },
          geometry: { type: "Polygon", coordinates: [ring] },
        },
      ],
    };
    const out = austria([buffer(file)]);
    const kept = (locationOf(out.situations[0]!).geometry!.coordinates as number[][][])[0]!;
    expect(kept.length).toBeLessThan(80);
    expect(kept.length).toBeGreaterThan(8);
  });
});

describe("the meteoalarm format: payloads", () => {
  test('{"warnings":[]} is a country with nothing in force: an accounted zero', () => {
    const out = parse({ alerts: [Buffer.from('{"warnings":[]}')] }, NOW);
    expect(out.situations).toEqual([]);
    expect(out.records).toMatchObject({ inputCount: 0, accepted: 0, terminal: 0 });
    expect(readMeteoAlarm(Buffer.from('{"warnings":[]}'))).toEqual([]);
  });

  test("the countries of one poll are one parse", () => {
    const out = parse(
      {
        alerts: [
          buffer(yellowIreland()),
          Buffer.from('{"warnings":[]}'),
          fixture("meteoalarm-france.json"),
        ],
      },
      NOW,
    );
    expect(out.situations.map((s) => locationOf(s).admin?.country)).toEqual(["IE", "FR", "FR"]);
    expect(out.records).toMatchObject({ inputCount: 3, accepted: 3 });
  });

  test("an entry with no alert is a malformed record; a payload that is no envelope, too, while another reads", () => {
    const out = parse(
      {
        alerts: [
          buffer({
            warnings: [{ uuid: "x" }, ...yellowIreland().warnings],
          }),
          Buffer.from("<html>Service Unavailable</html>"),
        ],
      },
      NOW,
    );
    expect(out.situations).toHaveLength(1);
    // The warnings of the country whose payload did not read have not ended.
    expect(out.unread).toMatchObject({ unnamed: 2 });
    expect(out.rejected).toBeUndefined();
    expect(drainSkipped(feed.id)).toEqual({ malformed: 2 });
  });

  test("when no payload is an envelope, the answer is the publisher's error and the parse fails", () => {
    expect(() => parse({ alerts: [Buffer.from('{"error":"limit"}')] }, NOW)).toThrow(
      /no list at warnings/,
    );
    expect(() => parse({ alerts: [Buffer.from("not json")] }, NOW)).toThrow();
  });

  test("awareness level green is no warning, and ends the one it updates", () => {
    const doc = json("meteoalarm-ireland.json") as {
      warnings: { alert: Record<string, unknown> & { info: Record<string, unknown>[] } }[];
    };
    const [green] = doc.warnings;
    const at = "2026-10-05T01:00:00Z";
    const out = parse({ alerts: [buffer(doc)] }, at);
    expect(out.situations).toEqual([]);
    // By design, so nothing of it was left unread.
    expect(out.records).toMatchObject({ inputCount: 1, accepted: 0, terminal: 1 });
    expect(drainSkipped(feed.id)).toEqual({});

    // The yellow warning it updates is over, whether or not the message says so.
    const level = (info: Record<string, unknown>, value: string) => ({
      ...info,
      parameter: [{ valueName: "awareness_level", value }],
    });
    const info = green!.alert.info[0]!;
    const yellow = {
      ...green!.alert,
      identifier: "yellow",
      info: [level(info, "2; yellow; Moderate")],
    };
    const update = {
      ...green!.alert,
      msgType: "Update",
      references: `${String(green!.alert["sender"])},yellow,${String(green!.alert["sent"])}`,
    };
    const poll = (...alerts: object[]) =>
      parse({ alerts: [buffer({ warnings: alerts.map((alert) => ({ alert })) })] }, at);
    expect(poll(yellow).situations).toHaveLength(1);
    expect(poll(yellow, update).situations).toEqual([]);
    expect(poll(yellow, update).records).toMatchObject({ uniqueCount: 2, terminal: 2 });
    // An all-clear is what a green message ends a warning with: it is published as ended.
    const allClear = { ...update, info: [{ ...info, responseType: ["AllClear"] }] };
    expect(poll(allClear).situations).toMatchObject([{ validity: { status: "ended" } }]);
    // Of a message with a green hazard and a yellow one, the yellow one is left.
    const both = { ...green!.alert, info: [info, { ...yellow.info[0], event: "Rain" }] };
    expect(poll(both).situations).toMatchObject([
      { details: { cap: { event: [{ text: "Rain" }] } } },
    ]);
  });

  test("a message that is not Actual is terminal", () => {
    const ireland = json("meteoalarm-ireland.json") as { warnings: { alert: CapAlert }[] };
    ireland.warnings[0]!.alert.status = "Test";
    const out = parse({ alerts: [buffer(ireland)] }, NOW);
    expect(out.situations).toEqual([]);
    expect(out.records).toMatchObject({ inputCount: 1, terminal: 1 });
  });
});

describe("MeteoAlarm's alias table", () => {
  test("the CSV is read with a byte-order mark, quotes and CRLF; a row short of a cell is skipped", () => {
    const csv =
      '﻿"CODE","ALIAS_CODE","ALIAS_TYPE"\r\n"FR006","FR815","NUTS3"\r\nFR006\r\n,FR815,NUTS3\r\nFR006,,NUTS3\r\n\r\nBE004,BE31,NUTS2\r\nBE004,BE24,NUTS2\r\n';
    const rows = readMeteoAlarmAliasCsv(csv);
    expect(rows).toEqual([
      ["FR006", "FR815", "NUTS3"],
      ["BE004", "BE31", "NUTS2"],
      ["BE004", "BE24", "NUTS2"],
    ]);
    expect(aliasIndex(rows).get("NUTS2:BE24")).toEqual(["BE004"]);
  });

  test("the vendored copy resolves the codes the live feeds send", () => {
    const index = aliasIndex((aliasSnapshot as unknown as MeteoAlarmAliasSnapshot).rows);
    expect(index.get("NUTS3:FR815")).toEqual(["FR006"]);
    expect(index.get("NUTS3:BG311")).toBeDefined();
    expect(index.get("NUTS2:HU21")).toBeDefined();
    expect(index.get("FIPS:EI26")).toEqual(["IE006"]);
    expect(index.get("CISORP:3104")).toEqual(["CZ03104"]);
    expect(index.get("WARNCELLID:501000005")).toEqual(["DE801"]);
  });
});

describe("the vendored Croatian county outlines", () => {
  test("hold each NUTS3 region once, with the Open Licence credit beside them", () => {
    const snapshot = hrCountySnapshot as unknown as HrCountySnapshot;
    expect(snapshot.counties.map((c) => c.nuts3)).toEqual(Object.keys(HR_NUTS3).sort());
    for (const c of snapshot.counties) expect(c.name).toBe(HR_NUTS3[c.nuts3]);
    expect(snapshot).toMatchObject({
      license: "LicenseRef-OD-HR",
      licenseUrl: "https://data.gov.hr/otvorena-dozvola",
      dataset: "https://geoportal.dgu.hr/services/atom/au/xml",
    });
    expect(snapshot.attribution).toContain(snapshot.dataset);
    expect(snapshot.attribution).toContain(snapshot.datasetUpdatedAt.slice(0, 10));
  });
});

describe("the meteoalarm format over its endpoints", () => {
  afterEach(() => vi.restoreAllMocks());

  test("a country that answers 404 leaves the others to publish", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const served = new Map<string, Uint8Array<ArrayBuffer>>([
      [
        "https://feeds.meteoalarm.org/api/v1/warnings/feeds-austria",
        new Uint8Array(fixture("meteoalarm-austria.json")),
      ],
      [
        "https://feeds.meteoalarm.org/api/v1/warnings/feeds-france",
        new Uint8Array(fixture("meteoalarm-france.json")),
      ],
      [
        "https://gitlab.com/meteoalarm-pm-group/documents/-/raw/master/MeteoAlarm_Geocodes_2026_07_31.json",
        new Uint8Array(fixture("meteoalarm-geocodes.json")),
      ],
    ]);
    const fetchFn = (async (input: string | URL | Request) => {
      const body = served.get(String(input));
      return body === undefined ? new Response("not found", { status: 404 }) : new Response(body);
    }) as never;
    const state = createFetchState();
    const at = Date.parse(AUSTRIA_AT);
    const alerts = await fetchEndpoint(feed, "alerts", fetchFn, { state, at });
    if (alerts.status !== "partial") throw new Error(`unexpected ${alerts.status}`);
    const shapes = await fetchEndpoint(feed, "geocodes", fetchFn, { state, at });
    if (shapes.status !== "fetched") throw new Error(`unexpected ${shapes.status}`);
    const out = parse({ alerts: alerts.buffers, geocodes: shapes.buffers }, AUSTRIA_AT);
    expect(sealFailures(out.situations)).toEqual([]);
    expect(out.situations.map((s) => locationOf(s).admin?.country)).toContain("AT");
    expect(locationOf(out.situations[0]!).geometryOrigin).toBe("derived");
    // France's Pyrénées-Orientales is drawn through the vendored aliases.
    const france = out.situations.filter((s) => locationOf(s).admin?.country === "FR");
    expect(france.map((s) => locationOf(s).geometryOrigin)).toContain("derived");
  });
});
