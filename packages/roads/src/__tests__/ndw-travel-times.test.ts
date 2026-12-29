import { Readable } from "node:stream";
import {
  __resetSkips,
  DigestTee,
  drainSkipped,
  type ParseContext,
} from "@openconditions/ingest-framework";
import { buildRegistry, kernelModule } from "@openconditions/model";
import { roadsModule } from "@openconditions/model-roads";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { roadsDomain } from "../domain.js";
import type { RoadFeed } from "../feed-schema.js";
import {
  createTravelTimeRoutesParser,
  parseTravelTimeRoutes,
  type TravelTimeRoutes,
} from "../travel-times/routes.js";
import { fixture, text } from "./flow-fixtures.js";
import { roadFeed } from "./helpers/road-feed.js";

const ROUTES = text("ndw-travel-times/routes.xml");
const READINGS = text("ndw-travel-times/readings.xml");
const FETCHED = "2026-12-29T19:28:37.000Z";
const CITY = "ABM01_1084_1086";
const FAST = "RWS08_VZP_001";
const EXIT = "POV01_AFR_22a_A28";
const FAULTY = "POV01_RWS1_OPR_32b";
const SPARSE = "PGL03_N311-3_ri_1-2";
const LOOPS = "RWS01_MONIBAS_0281hrl0209ra0";
const PLATES = "GRT03_MORO_3043_2";

const feed: RoadFeed = roadFeed({
  id: "nl-ndw-traveltimes",
  region: "nl",
  product: "traveltimes",
  format: "datex2-travel-times",
  attribution: "NDW / Rijkswaterstaat",
  license: "CC0-1.0",
});
const format = roadsDomain.formats["datex2-travel-times"]!;

type Draft = Record<string, unknown>;
const context = (sites: unknown, extra: Partial<ParseContext> = {}): ParseContext => ({
  fetchedAt: FETCHED,
  cadenceSec: 300,
  reference: { sites },
  ...extra,
});
const parse = (
  xml = READINGS,
  table: TravelTimeRoutes = parseTravelTimeRoutes(ROUTES),
  extra: Partial<ParseContext> = {},
) => format.parse(feed, { main: [Buffer.from(xml)] }, context(table, extra));
const featureOf = (out: { features: Draft[] }, id: string) =>
  out.features.find((f) => f["id"] === `oc:feature:${feed.id}:${id}`);
const readingOf = (out: { observations: Draft[] }, id: string) =>
  out.observations.find(
    (o) => (o["subject"] as Draft)["featureId"] === `oc:feature:${feed.id}:${id}`,
  );

/** The document with `change` applied to one site's element only. */
function edited(xml: string, id: string, change: (site: string) => string): string {
  const lines = xml.split("\n");
  const at = lines.findIndex((l) => l.includes(`id="${id}"`));
  if (at < 0) throw new Error(`no site ${id}`);
  const before = lines[at] as string;
  const after = change(before);
  if (after === before) throw new Error(`the edit of ${id} changed nothing`);
  lines[at] = after;
  return lines.join("\n");
}

beforeEach(() => __resetSkips());

describe("the route table", () => {
  it("keeps the floating car data routes with their revision, length and index", () => {
    const table = parseTravelTimeRoutes(ROUTES);
    expect(table).toMatchObject({ tableId: "NDW01_AVG_TRAVELTIME", tableVersion: "latest" });
    expect([...table.routes.keys()]).toEqual([CITY, FAST, EXIT, FAULTY, SPARSE]);
    expect(Object.fromEntries(table.unread)).toEqual({
      [LOOPS]: "other_method",
      [PLATES]: "other_method",
    });
    expect(table.routes.get(CITY)).toMatchObject({
      version: "10",
      versionTime: "2026-12-21T15:19:29Z",
      index: "1",
      lengthM: 237.707,
      name: "Heemstedestraat_Hoofddorpplein_Westlandgracht",
      nameLang: "nl",
      startCarriageway: "main",
      endCarriageway: "main",
    });
    // Published as latitude, longitude.
    expect([...(table.routes.get(CITY)?.line.subarray(0, 4) ?? [])]).toEqual([
      4.849505, 52.351594, 4.849387, 52.351614,
    ]);
  });

  it("reads the secondary description as the start and the primary one as the end", () => {
    expect(parseTravelTimeRoutes(ROUTES).routes.get(EXIT)).toMatchObject({
      startCarriageway: "main",
      endCarriageway: "exit",
    });
  });

  it("reads the same routes whatever the chunks split", () => {
    const parser = createTravelTimeRoutesParser();
    for (let i = 0; i < ROUTES.length; i += 7) parser.write(ROUTES.slice(i, i + 7));
    expect(parser.close()).toEqual(parseTravelTimeRoutes(ROUTES));
  });

  it("refuses a table that broke off instead of dropping the routes behind the break", () => {
    expect(() => parseTravelTimeRoutes(ROUTES.slice(0, ROUTES.length / 2))).toThrow();
    expect(() => parseTravelTimeRoutes("<html><body>Bad gateway</body></html>")).toThrow(
      /no measurementSiteTable/,
    );
    expect(() => parseTravelTimeRoutes(`<!DOCTYPE x [<!ENTITY a "b">]>${ROUTES}`)).toThrow();
  });

  it.each([
    ["no revision", (s: string) => s.replace(/ version="\d+"/, "")],
    ["no index", (s: string) => s.replace('Characteristics index="1"', "Characteristics")],
    ["another value type", (s: string) => s.replace("travelTimeInformation", "trafficSpeed")],
    ["one vehicle class only", (s: string) => s.replace("anyVehicle", "lorry")],
    ["no period", (s: string) => s.replace(/<roa:period>.*<\/roa:period>/, "")],
    // 72 seconds of one are no 72 seconds of the other.
    ["a period of two minutes", (s: string) => s.replace("<roa:period>60.0", "<roa:period>120.0")],
    ["a hexadecimal length", (s: string) => s.replace("237.707", "0xed")],
    ["a hexadecimal coordinate", (s: string) => s.replace("52.351594", "0x34")],
    ["no length", (s: string) => s.replace(/(lengthAffected>)[\d.]+/, "$10")],
    ["a line with an odd coordinate", (s: string) => s.replace("<loc:posList>", "$&52.1 ")],
    ["a line off the globe", (s: string) => s.replace("<loc:posList>", "$&95 4 ")],
    ["two lines", (s: string) => s.replace(/<loc:gmlLineString>.*<\/loc:gmlLineString>/, "$&$&")],
  ])("places no reading by a route with %s", (_what, change) => {
    const table = parseTravelTimeRoutes(edited(ROUTES, CITY, change));
    expect(table.routes.has(CITY)).toBe(false);
    expect(table.unread.get(CITY)).toBe("unusable");
    expect(table.routes.has(FAST)).toBe(true);
  });

  it("refuses a table of another product or layout instead of withdrawing the routes", () => {
    const refused = (xml: string, why: RegExp) =>
      expect(() => parseTravelTimeRoutes(xml)).toThrow(why);
    refused(READINGS, /MeasuredDataPublication is no MeasurementSiteTablePublication/);
    refused(ROUTES.replaceAll('modelBaseVersion="3"', 'modelBaseVersion="4"'), /version 4/);
    refused(ROUTES.replaceAll(">60.0<", ">120.0<"), /0 usable routes/);
    // Most routes no longer make sense: the layout changed, they are not gone.
    let changed = ROUTES;
    for (const id of [CITY, FAST, EXIT])
      changed = edited(changed, id, (s) => s.replace("lengthAffected>", "lengthAffected>about "));
    refused(changed, /2 usable routes, 3 not understood/);
  });

  it("trusts neither of two definitions of one route", () => {
    const line = ROUTES.split("\n").find((l) => l.includes(`id="${CITY}"`)) as string;
    const table = parseTravelTimeRoutes(ROUTES.replace(line, `${line}${line}${line}`));
    expect(table.unread.get(CITY)).toBe("unusable");
    expect(table.routes.has(CITY)).toBe(false);
  });
});

describe("travel times", () => {
  it("states the time, its period, method, reference and scores", () => {
    const out = parse();
    expect(readingOf(out, CITY)).toMatchObject({
      property: "traffic.travel_time",
      result: { type: "quantity", value: 25.521532, unit: "s" },
      // NDW states the start of the minute.
      phenomenonTime: { start: "2026-12-29T19:26:00.000Z", end: "2026-12-29T19:27:00.000Z" },
      aggregation: "mean",
      measurement: {
        method: "reconstituted",
        routeLength: { value: 237.707, unit: "m" },
        expected: { value: 34.17289, unit: "s" },
        availabilityPct: 100,
        coveragePct: 99,
        timelinessPct: 65.59976,
      },
      provenance: {
        sourceFormat: "datex2-travel-times",
        recordId: CITY,
        recordVersion: "10",
        attribution: { provider: "NDW / Rijkswaterstaat", license: "CC0-1.0" },
      },
    });
    // The reference is what NDW expects at this time, and the score is no count of vehicles.
    expect(readingOf(out, CITY)).not.toHaveProperty("baseline");
    expect(readingOf(out, CITY)).not.toHaveProperty("quality");
  });

  it("describes each route without claiming a travel direction or free flow", () => {
    const out = parse();
    expect(featureOf(out, EXIT)).toMatchObject({
      kind: "travel_time_route",
      location: {
        extent: "linear",
        geometryOrigin: "site_table",
        roads: [{ carriageway: "main" }, { carriageway: "exit" }],
      },
      provenance: { recordVersion: "2" },
      details: {
        length: { value: 541.05, unit: "m" },
        equipment: "probe",
        startCarriageway: "main",
        endCarriageway: "exit",
      },
    });
    for (const f of out.features) {
      expect(f["location"]).not.toHaveProperty("direction");
      expect(f["details"]).not.toHaveProperty("freeFlowTravelTime");
    }
  });

  it("drafts only what the registry accepts", () => {
    const registry = buildRegistry([kernelModule, roadsModule]);
    const { features, observations } = parse();
    expect(observations).toHaveLength(5);
    for (const draft of [...features, ...observations]) {
      expect(registry.validateDraft(draft)).toMatchObject({ ok: true });
    }
  });

  it("states that a time is unknown where NDW has none", () => {
    const out = parse();
    expect(readingOf(out, FAULTY)).toMatchObject({
      result: { type: "unknown" },
      quality: { dataError: true },
    });
    expect(readingOf(out, SPARSE)).toMatchObject({ result: { type: "unknown" } });
    expect(readingOf(out, SPARSE)).not.toHaveProperty("quality");
    expect(readingOf(out, SPARSE)).not.toHaveProperty("measurement");
    // Neither is a fault of the document, and other methods are left out on purpose.
    expect(drainSkipped(feed.id)).toEqual({});
  });

  it("does not trust a positive time that is marked as faulty", () => {
    const xml = edited(READINGS, FAST, (s) =>
      s.replace("<roa:duration>", "<com:dataError>true</com:dataError><roa:duration>"),
    );
    expect(readingOf(parse(xml), FAST)).toMatchObject({
      result: { type: "unknown" },
      quality: { dataError: true },
    });
  });

  it("leaves out a reference or a score that is not stated", () => {
    const xml = edited(READINGS, FAST, (s) =>
      s
        .replace('supplierCalculatedDataQuality="99.676636"', 'supplierCalculatedDataQuality="-1"')
        .replace("<roa:duration>24.114155", "<roa:duration>-1.0"),
    );
    expect(readingOf(parse(xml), FAST)?.["measurement"]).toEqual({
      method: "reconstituted",
      routeLength: { value: 770.319, unit: "m" },
      availabilityPct: 100,
      coveragePct: 100,
    });
  });

  it.each([
    ["another index", (s: string) => s.replace('index="1"', 'index="2"'), "malformed"],
    ["a clock without a zone", (s: string) => s.replace("19:26:00Z", "19:26:00"), "malformed"],
    ["a clock between minutes", (s: string) => s.replace("19:26:00Z", "19:26:30Z"), "malformed"],
    ["a date the calendar lacks", (s: string) => s.replace("12-29T", "02-30T"), "malformed"],
    [
      "a clock that is said to be the end",
      (s: string) => s.replace("<roa:timeValue>", "<roa:timeMeaning>endTime</roa:timeMeaning>$&"),
      "malformed",
    ],
    [
      "a period of its own",
      (s: string) =>
        s.replace("</roa:timeValue>", "$&<roa:period><com:startOfPeriod/></roa:period>"),
      "malformed",
    ],
    [
      "a time of its own beside the default",
      (s: string) =>
        s.replace(
          "<roa:travelTimeType>",
          "<roa:measurementOrCalculationTime><roa:timeValue>2026-12-29T19:20:00Z</roa:timeValue></roa:measurementOrCalculationTime>$&",
        ),
      "malformed",
    ],
    [
      "two clocks",
      (s: string) => s.replace(/<roa:timeValue>.*?<\/roa:timeValue>/, "$&$&"),
      "malformed",
    ],
    [
      "a forecast",
      (s: string) => s.replace("<roa:basicData", "<roa:forecast>true</roa:forecast>$&"),
      "malformed",
    ],
    [
      "one vehicle class",
      (s: string) => s.replace("<roa:travelTime ", "<roa:vehicleType>lorry</roa:vehicleType>$&"),
      "malformed",
    ],
    [
      "an error flag that is none",
      (s: string) =>
        s.replace("<roa:duration>", "<com:dataError>perhaps</com:dataError><roa:duration>"),
      "malformed",
    ],
    [
      "two error flags",
      (s: string) =>
        s.replace(
          "<roa:duration>",
          "<com:dataError>false</com:dataError><com:dataError>true</com:dataError>$&",
        ),
      "malformed",
    ],
    [
      "two durations",
      (s: string) => s.replace("<roa:duration>", "<roa:duration>20</roa:duration>$&"),
      "malformed",
    ],
    ["no duration", (s: string) => s.replace(/<roa:duration>.*?<\/roa:duration>/, ""), "malformed"],
    ["a hexadecimal duration", (s: string) => s.replace("23.347067", "0x17"), "malformed"],
    [
      "a hexadecimal score",
      (s: string) => s.replace('DataQuality="99.676636"', 'DataQuality="0x64"'),
      "malformed",
    ],
    ["a broken reference value", (s: string) => s.replace("24.114155", "0x18"), "malformed"],
    [
      "two travel times",
      (s: string) => s.replace(/<roa:travelTime .*?<\/roa:travelTime>/, "$&$&"),
      "malformed",
    ],
    [
      "two methods",
      (s: string) => s.replace(/<roa:travelTimeType>.*?<\/roa:travelTimeType>/, "$&$&"),
      "malformed",
    ],
    ["a clock in the future", (s: string) => s.replace("19:26:00Z", "19:40:00Z"), "malformed"],
    ["a duration that is no number", (s: string) => s.replace("23.347067", "fast"), "malformed"],
    ["another method", (s: string) => s.replace("reconstituted", "estimated"), "unknown_type"],
    [
      "another kind of value",
      (s: string) => s.replace(":TravelTimeData", ":TrafficSpeed"),
      "unknown_type",
    ],
  ] as const)("withdraws the time of a reading with %s and counts it", (_what, change, reason) => {
    const out = parse(edited(READINGS, FAST, change));
    expect(readingOf(out, FAST)).toMatchObject({
      result: { type: "unknown" },
      phenomenonTime: { start: "2026-12-29T19:26:00.000Z" },
    });
    expect(readingOf(out, CITY)).toMatchObject({ result: { type: "quantity" } });
    expect(drainSkipped(feed.id)).toEqual({ [reason]: 1 });
  });

  it("reads what states the profile's defaults as it reads the defaults", () => {
    const xml = edited(READINGS, FAST, (s) =>
      s
        .replace("<roa:timeValue>", "<roa:timeMeaning>beginTime</roa:timeMeaning>$&")
        .replace("<roa:basicData", "<roa:forecast>false</roa:forecast>$&")
        .replace("<roa:travelTime ", "<roa:vehicleType>anyVehicle</roa:vehicleType>$&")
        .replace("<roa:duration>", "<com:dataError>0</com:dataError>$&"),
    );
    expect(readingOf(parse(xml), FAST)).toEqual(readingOf(parse(), FAST));
  });

  it("withholds a time of another revision and asks for the table again", () => {
    const referenceOutdated = vi.fn();
    const xml = edited(READINGS, FAST, (s) => s.replace('version="61"', 'version="62"'));
    const out = parse(xml, undefined, { referenceOutdated });
    expect(readingOf(out, FAST)).toMatchObject({ result: { type: "unknown" } });
    expect(featureOf(out, FAST)).toBeDefined();
    expect(referenceOutdated).toHaveBeenCalledExactlyOnceWith("sites");
    expect(drainSkipped(feed.id)).toEqual({ no_geometry: 1 });
  });

  it("asks for the table when a route is new, not for one the table reads another way", () => {
    const referenceOutdated = vi.fn();
    parse(READINGS, undefined, { referenceOutdated });
    expect(referenceOutdated).not.toHaveBeenCalled();
    const out = parse(READINGS.replace(`id="${CITY}"`, 'id="NEW_ROUTE"'), undefined, {
      referenceOutdated,
    });
    expect(referenceOutdated).toHaveBeenCalledExactlyOnceWith("sites");
    expect(featureOf(out, "NEW_ROUTE")).toBeUndefined();
    // The route the publication no longer states has no time.
    expect(readingOf(out, CITY)).toMatchObject({ result: { type: "unknown" } });
  });

  it("believes neither of two readings of one route", () => {
    const line = READINGS.split("\n").find((l) => l.includes(`id="${FAST}"`)) as string;
    expect(readingOf(parse(READINGS.replace(line, line + line)), FAST)).toMatchObject({
      result: { type: "unknown" },
    });
  });

  it("holds every route of its table, so a dropped one is withdrawn", () => {
    expect(parse().featuresComplete).toBe(true);
  });

  it("refuses a document that is not the whole publication of this table", () => {
    const referenceOutdated = vi.fn();
    expect(() => parse(READINGS.slice(0, READINGS.length / 2))).toThrow();
    expect(() => parse(ROUTES)).toThrow(/is no MeasuredDataPublication/);
    expect(() =>
      parse(READINGS.replaceAll('modelBaseVersion="3"', 'modelBaseVersion="2"')),
    ).toThrow(/version 2 is not read/);
    expect(() =>
      parse(READINGS.replace("NDW01_AVG_TRAVELTIME", "NDW02_AVG_TRAVELTIME"), undefined, {
        referenceOutdated,
      }),
    ).toThrow(/another site table/);
    expect(referenceOutdated).toHaveBeenCalledWith("sites");
    expect(() => format.parse(feed, { main: [Buffer.from(READINGS)] }, context(undefined))).toThrow(
      /no route table/,
    );
  });

  const PUBLISHED = /<com:publicationTime>.*?<\/com:publicationTime>/;
  it.each([
    ["no publicationTime", (s: string) => s.replace(PUBLISHED, "")],
    ["two publicationTimes", (s: string) => s.replace(PUBLISHED, "$&$&")],
    ["a publicationTime without a zone", (s: string) => s.replace("000453934Z", "000453934")],
    [
      "a publicationTime the calendar lacks",
      (s: string) => s.replace("2026-12-29T19:27", "2026-11-31T19:27"),
    ],
    [
      "a publicationTime in the future",
      (s: string) => s.replace("2026-12-29T19:27", "2026-12-29T19:47"),
    ],
    ["no model version", (s: string) => s.replaceAll(' modelBaseVersion="3"', "")],
    ["no publication type", (s: string) => s.replace('xsi:type="roa:MeasuredDataPublication"', "")],
    [
      "no table reference",
      (s: string) => s.replace(/<roa:measurementSiteTableReference [^>]*>/, ""),
    ],
  ])("refuses a document with %s, though it states every route", (_what, change) => {
    const xml = change(READINGS);
    expect(xml).not.toBe(READINGS);
    expect(() => parse(xml)).toThrow(/travel times:/);
  });

  it("refuses a document that says nothing usable about most routes", () => {
    // Only the table reference is left. Reading it as "no route has a time" would blank the country.
    const empty = READINGS.replace(/<roa:siteMeasurements>[\s\S]*<\/roa:siteMeasurements>/, "");
    expect(empty).toContain("measurementSiteTableReference");
    expect(() => parse(empty)).toThrow(/about 0 of 5 routes/);
    const only = (...ids: string[]) =>
      READINGS.split("\n")
        .filter(
          (l) => !l.startsWith("<roa:siteMeasurements>") || ids.some((id) => l.includes(`"${id}"`)),
        )
        .join("\n");
    expect(() => parse(only(LOOPS, PLATES))).toThrow(/about 0 of 5 routes/);
    expect(() => parse(only(CITY, FAST))).toThrow(/about 2 of 5 routes/);
    expect(() => parse(READINGS.replaceAll('index="1"', 'index="2"'))).toThrow(/about 0 of 5/);
    // A stated -1 or fault is a usable statement, and a few missing routes have no time.
    const out = parse(only(FAULTY, SPARSE, FAST));
    expect(out.observations.map((o) => (o["result"] as Draft)["type"])).toEqual([
      "unknown",
      "quantity",
      "unknown",
      "unknown",
      "unknown",
    ]);
  });

  it("streams to the same drafts, also when a chunk splits a character", async () => {
    const xml = READINGS.replace("<com:country>nl<", "<com:country>nl ë<");
    const bytes = Buffer.from(xml);
    const cut = bytes.indexOf(0xc3) + 1;
    const table = parseTravelTimeRoutes(fixture("ndw-travel-times/routes.xml"));
    const finished: boolean[] = [];
    const input = (chunks: Buffer[]) => ({
      url: "https://example.test/times.xml",
      open: async () => Readable.from(chunks),
      tee: async () => ({
        tee: new DigestTee("https://example.test/times.xml"),
        finish: async (ok: boolean) => {
          finished.push(ok);
        },
      }),
    });
    const { output } = await format.stream!.read(
      feed,
      input([bytes.subarray(0, cut), bytes.subarray(cut)]),
      context(table),
    );
    expect(output).toEqual(parse(xml, table));
    expect(finished).toEqual([true]);
    await expect(
      format.stream!.read(feed, input([bytes.subarray(0, cut)]), context(table)),
    ).rejects.toThrow();
  });
});
