import { describe, expect, it } from "vitest";
import { CTX, flowFeed, flows, readings, text } from "./flow-fixtures.js";
import { createMeasuredDataParser, parseDatexMeasuredData } from "./oracle/measured-data.js";
import { createSiteTableParser } from "./oracle/site-table.js";
import { parseDatexSiteTable } from "./reference-documents.js";

const feed = flowFeed("nl-ndw-flow");
const table = text("ndw-flow-v3/sites.xml");
const measurements = text("ndw-flow-v3/measurements.xml");
const source = {
  id: feed.id,
  attribution: feed.attribution,
  license: feed.license,
  country: "NL",
  laneNumbering: "left_first" as const,
};
const GAD = "GAD02_Amstd_31_0";
const RWS = "RWS01_MONIBAS_0010vwa0108ra";
const parse = (xml = measurements, sites = parseDatexSiteTable(table)) =>
  parseDatexMeasuredData(xml, source, sites, CTX);

describe("NDW DATEX II v3 flow migration", () => {
  it("carries the published carriageway onto the site and its readings", () => {
    const out = flows(feed, measurements, parseDatexSiteTable(table), {
      ...CTX,
      now: "2026-10-16T09:56:00Z",
    });
    expect(out.features).toMatchObject([
      { location: { roads: [{ carriageway: "main" }] } },
      { location: { roads: [{ carriageway: "exit" }] } },
    ]);
    expect(out.observations).toContainEqual(
      expect.objectContaining({
        property: "traffic.speed",
        subject: { kind: "feature", featureId: `oc:feature:${feed.id}:${RWS}` },
        location: expect.objectContaining({ roads: [{ carriageway: "exit" }] }),
      }),
    );
  });

  it("uses only the bearing and road number of the measured location", () => {
    const xml = table
      .replace("<loc:pointCoordinates>", "<loc:bearing>0</loc:bearing><loc:pointCoordinates>")
      .replace(
        "<loc:carriageway>",
        "<loc:roadInformation><loc:roadNumber>A 12</loc:roadNumber></loc:roadInformation><loc:carriageway>",
      );
    const out = flows(feed, measurements, parseDatexSiteTable(xml), {
      ...CTX,
      now: "2026-10-16T09:56:00Z",
    });
    expect(out.features[0]).toMatchObject({
      location: {
        direction: { basis: "bearing", value: "unknown", bearingDeg: 0 },
        roads: [{ ref: "A 12", carriageway: "main" }],
      },
    });
    expect(out.features[1]?.["location"]).not.toHaveProperty("direction");
  });

  it("joins captured v3 site ids to geometry and indexed metadata", () => {
    const sites = parseDatexSiteTable(table);
    expect([...sites.keys()]).toEqual([GAD, RWS]);
    expect(sites.get(RWS)).toMatchObject({
      version: "1742",
      geometry: { type: "Point", coordinates: [5.04329, 52.32839] },
      name: "0010vwa0108ra",
      nameLang: "nl",
      equipment: "loop",
      laneCount: 2,
    });
    expect(sites.get(RWS)?.channels?.get("2")).toEqual({
      property: "traffic.speed",
      vehicleClass: "any",
      periodSec: 60,
    });
    expect(sites.get(GAD)?.channels?.size).toBe(24);
  });

  it("preserves measured times, counts and all-vehicle totals without counting length bands twice", () => {
    const out = parse();
    expect(out.readings).toHaveLength(2);
    expect(out.readings[0]).toMatchObject({
      site: GAD,
      at: "2026-10-16T09:55:00Z",
      periodSec: 60,
      speedKph: (56 * 11 + 46 * 8) / 19,
      sampleCount: 19,
      volume: 1140,
    });
    expect(out.readings[1]).toMatchObject({
      site: RWS,
      at: "2026-10-16T09:54:00Z",
      speedKph: 62,
      volume: 540,
    });
    expect(out.readings[0]?.channels?.find((c) => c.key === "8")).toMatchObject({
      property: "traffic.speed",
      value: 56,
      sampleCount: 11,
    });
    expect(out.readings[0]?.channels?.some((c) => c.key === "7")).toBe(false);
    expect(out.readings[0]?.declaredChannels?.find((c) => c.key === "7")).toEqual({
      key: "7",
      property: "traffic.speed",
    });
  });

  it("finds its table outdated by a site it has not, or has in another revision", () => {
    const outdated = (xml: string, sites?: ReturnType<typeof parseDatexSiteTable>) => {
      const parser = createMeasuredDataParser(source, sites);
      parser.write(xml);
      return parser.close().tableOutdated;
    };
    const sites = parseDatexSiteTable(table);
    const added = measurements.replaceAll(`id="${GAD}"`, 'id="NEW"');
    expect(outdated(measurements, sites)).toBe(false);
    expect(outdated(added, sites)).toBe(true);
    expect(outdated(measurements.replaceAll('version="1742"', 'version="1743"'), sites)).toBe(true);
    expect(outdated(added)).toBe(false);
  });

  it("takes no site's name from the class its reference is of", () => {
    const named = (reference: string) =>
      parseDatexMeasuredData(
        `<d2LogicalModel><siteMeasurements>${reference}<posList>52 5 53 6</posList><measuredValue index="1"><averageVehicleSpeed><speed>50</speed></averageVehicleSpeed></measuredValue></siteMeasurements></d2LogicalModel>`,
        source,
        undefined,
        CTX,
      ).readings.map((r) => r.site);
    const reference = '<measurementSiteReference targetClass="MeasurementSiteRecord"';
    expect(named(`${reference}>SITE-42</measurementSiteReference>`)).toEqual(["SITE-42"]);
    expect(named(`${reference}/>`)).toEqual(["site-1"]);
  });

  describe("dates a reading by the minute that starts at timeValue", () => {
    const ctx = { now: "2026-10-16T09:57:30Z", cadenceSec: 60 };
    const gad = (xml = measurements, siteTable = table, of = feed) =>
      flows(of, xml, parseDatexSiteTable(siteTable), ctx).observations.filter(
        (o) => (o["subject"] as { featureId: string }).featureId === `oc:feature:${of.id}:${GAD}`,
      );
    const times = (observations: Record<string, unknown>[]) => [
      ...new Set(observations.map((o) => JSON.stringify(o["phenomenonTime"]))),
    ];
    const time = (xml: string) => measurements.replace("2026-10-16T09:55:00Z", xml);

    it("runs the site's and every channel's period forward from the start", () => {
      const observations = gad();
      expect(observations.length).toBeGreaterThan(2);
      expect(times(observations)).toEqual([
        JSON.stringify({ start: "2026-10-16T09:55:00.000Z", end: "2026-10-16T09:56:00.000Z" }),
      ]);
    });

    it("gives each channel its own period from the shared start", () => {
      // The first index is a volume; its period no longer matches the others.
      const mixed = table.replace("<roa:period>60.0</roa:period>", "<roa:period>300</roa:period>");
      const out = flows(feed, measurements, parseDatexSiteTable(mixed), ctx);
      const at = (key?: string) =>
        readings(out, feed.id, GAD, "traffic.volume", key)[0]!["phenomenonTime"];
      expect(at("1")).toEqual({
        start: "2026-10-16T09:55:00.000Z",
        end: "2026-10-16T10:00:00.000Z",
      });
      expect(at("2")).toEqual({
        start: "2026-10-16T09:55:00.000Z",
        end: "2026-10-16T09:56:00.000Z",
      });
      expect(at()).toEqual({ instant: "2026-10-16T09:55:00.000Z" });
    });

    it.each([
      ["no period", ""],
      ["a zero period", "<roa:period>0</roa:period>"],
      ["an unreadable period", "<roa:period>minute</roa:period>"],
    ])("keeps the stated instant when the table has %s", (_name, period) => {
      const xml = table.replaceAll("<roa:period>60.0</roa:period>", period);
      expect(times(gad(measurements, xml))).toEqual([
        JSON.stringify({ instant: "2026-10-16T09:55:00.000Z" }),
      ]);
    });

    it.each([
      ["missing", ""],
      ["unreadable", "soon"],
      ["without a zone", "2026-10-16T09:55:00"],
    ])("ends the period at the poll when the time is %s", (_name, value) => {
      expect(times(gad(time(value)))).toEqual([
        JSON.stringify({ start: "2026-10-16T09:56:00.000Z", end: "2026-10-16T09:57:00.000Z" }),
      ]);
    });

    /** The poll-dated period: the poll floored to its cadence, as the end. */
    const POLLED = JSON.stringify({
      start: "2026-10-16T09:56:00.000Z",
      end: "2026-10-16T09:57:00.000Z",
    });
    /** The minute 09:55:00 stands for at each position. */
    const MINUTE = {
      start: { start: "2026-10-16T09:55:00.000Z", end: "2026-10-16T09:56:00.000Z" },
      middle: { start: "2026-10-16T09:54:30.000Z", end: "2026-10-16T09:55:30.000Z" },
      end: { start: "2026-10-16T09:54:00.000Z", end: "2026-10-16T09:55:00.000Z" },
    } as const;
    const POSITIONS = [undefined, "start", "middle", "end"] as const;
    const configured = (measurementTimePosition: (typeof POSITIONS)[number]) =>
      flowFeed("nl-ndw-flow", undefined, { measurementTimePosition });
    const TIME_VALUE = "<roa:timeValue>2026-10-16T09:55:00Z</roa:timeValue>";
    /** The first site's time as DATEX v3 can write it: its `timeMeaning` before it, a period after it. */
    const stated = (meaning: string, timeValue = TIME_VALUE) =>
      measurements.replace(
        TIME_VALUE,
        `<roa:timeMeaning>${meaning}</roa:timeMeaning>
        ${timeValue}
        <roa:period>
          <com:startOfPeriod>2026-10-16T01:00:00Z</com:startOfPeriod>
          <com:endOfPeriod>2026-10-16T02:00:00Z</com:endOfPeriod>
        </roa:period>`,
      );
    const plain = measurements.replace(/>\s*<roa:timeValue>([^<]*)<\/roa:timeValue>\s*</g, ">$1<");

    it.each([
      ["beginTime", MINUTE.start],
      ["middleTime", MINUTE.middle],
      ["endTime", MINUTE.end],
    ])("takes an explicit %s whatever the feed declares", (meaning, expected) => {
      for (const own of POSITIONS) {
        expect(times(gad(stated(meaning), table, configured(own))), String(own)).toEqual([
          JSON.stringify(expected),
        ]);
      }
    });

    it.each([
      ["a v3 timeValue", measurements],
      ["the plain time of v1 and v2", plain],
    ])(
      "reads %s without a timeMeaning as the feed declares, and as the end by default",
      (_n, xml) => {
        for (const own of POSITIONS) {
          expect(times(gad(xml, table, configured(own))), String(own)).toEqual([
            JSON.stringify(MINUTE[own ?? "end"]),
          ]);
        }
      },
    );

    it.each(["_extended", "", "begintime", "constructor"])(
      "leaves a timeMeaning it cannot read (%j) to the feed",
      (meaning) => {
        for (const own of POSITIONS) {
          expect(times(gad(stated(meaning), table, configured(own))), String(own)).toEqual([
            JSON.stringify(MINUTE[own ?? "end"]),
          ]);
        }
      },
    );

    it.each(["beginTime", "middleTime", "endTime"])(
      "ends the period at the poll when a %s has no time it can place",
      (meaning) => {
        for (const value of [
          "",
          "<roa:timeValue/>",
          "<roa:timeValue>soon</roa:timeValue>",
          "<roa:timeValue>2026-10-16T09:55:00</roa:timeValue>",
        ]) {
          expect(times(gad(stated(meaning, value))), value).toEqual([POLLED]);
        }
      },
    );

    it("centres each channel's own period on a middleTime, to the half second", () => {
      const mixed = table.replace("<roa:period>60.0</roa:period>", "<roa:period>61</roa:period>");
      const out = flows(feed, stated("middleTime"), parseDatexSiteTable(mixed), ctx);
      const at = (key?: string) =>
        readings(out, feed.id, GAD, "traffic.volume", key)[0]!["phenomenonTime"];
      expect(at("1")).toEqual({
        start: "2026-10-16T09:54:29.500Z",
        end: "2026-10-16T09:55:30.500Z",
      });
      expect(at("2")).toEqual(MINUTE.middle);
      expect(at()).toEqual({ instant: "2026-10-16T09:55:00.000Z" });
    });

    it("leaves the time of a single value out of the site's", () => {
      const xml = measurements.replaceAll(
        '<roa:basicData xsi:type="roa:TrafficFlow">',
        "$&<roa:measurementOrCalculationTime><roa:timeMeaning>endTime</roa:timeMeaning>" +
          "<roa:timeValue>2026-10-16T01:00:00Z</roa:timeValue></roa:measurementOrCalculationTime>",
      );
      expect(parse(xml)).toEqual(parse());
      expect(times(gad(xml))).toEqual([JSON.stringify(MINUTE.start)]);
    });

    it("keeps each site's position its own, streamed in any chunking or buffered", () => {
      const sites = parseDatexSiteTable(table);
      const declared = { ...source, measurementTimePosition: "start" as const };
      // An observationTime is not a measurementTimeDefault: the feed's position is not its.
      const observed = plain.replaceAll("roa:measurementTimeDefault>", "roa:observationTime>");
      for (const [xml, positions] of [
        [measurements, ["start", "start"]],
        [stated("middleTime"), ["middle", "start"]],
        [stated("endTime"), ["end", "start"]],
        [observed, [undefined, undefined]],
      ] as const) {
        const buffered = parseDatexMeasuredData(xml, declared, sites, CTX);
        expect(buffered.readings.map((r) => r.at)).toEqual([
          "2026-10-16T09:55:00Z",
          "2026-10-16T09:54:00Z",
        ]);
        expect(buffered.readings.map((r) => r.timePosition)).toEqual(positions);
        for (const size of [1, 7, 64]) {
          const reader = createMeasuredDataParser(declared, sites);
          for (let i = 0; i < xml.length; i += size) reader.write(xml.slice(i, i + size));
          expect(reader.close()).toEqual(buffered);
        }
      }
    });
  });

  it("does not invent lane assignments absent from the v3 table", () => {
    const { readings } = parse();
    expect(readings).toHaveLength(2);
    for (const reading of readings) {
      expect(reading.channels?.length, reading.site).toBeGreaterThan(0);
      for (const channel of reading.channels!) expect(channel.lane).toBeUndefined();
    }
  });

  it("reads the v3 structured laneNumber when a publisher supplies it", () => {
    const withLane = table.replace(
      "<roa:specificMeasurementValueType>trafficFlow</roa:specificMeasurementValueType>",
      "<roa:specificLane><roa:laneNumber>lane2</roa:laneNumber></roa:specificLane>" +
        "<roa:specificMeasurementValueType>trafficFlow</roa:specificMeasurementValueType>",
    );
    expect(
      parse(measurements, parseDatexSiteTable(withLane)).readings[0]?.channels?.[0],
    ).toMatchObject({
      key: "1",
      lane: 2,
      value: 0,
    });
  });

  it.each(["9999", ""])(
    "refuses a v3 measurement without matching site version (%s)",
    (version) => {
      const xml = measurements.replace(
        `id="${RWS}" version="1742"`,
        `id="${RWS}"${version ? ` version="${version}"` : ""}`,
      );
      expect(parse(xml).readings.map((r) => r.site)).toEqual([GAD]);
    },
  );

  it("does not admit a v3 station whose table omits its revision", () => {
    const unversioned = table.replace(`id="${RWS}" version="1742"`, `id="${RWS}"`);
    expect(parseDatexSiteTable(unversioned).has(RWS)).toBe(false);
    expect(
      parse(measurements, parseDatexSiteTable(unversioned)).readings.map((r) => r.site),
    ).toEqual([GAD]);
  });

  it("keeps a real zero speed but withholds errors, sentinels and zero-input speeds", () => {
    const base = measurements.replace("<com:speed>62.0</com:speed>", "<com:speed>0</com:speed>");
    expect(parse(base).readings[1]?.channels?.find((c) => c.key === "2")?.value).toBe(0);
    for (const change of [
      "<com:dataError>true</com:dataError><com:speed>62.0</com:speed>",
      "<com:speed>-1</com:speed>",
    ]) {
      const xml = measurements.replace("<com:speed>62.0</com:speed>", change);
      expect(parse(xml).readings[1]?.channels?.some((c) => c.key === "2")).toBe(false);
      expect(parse(xml).readings[1]?.channels?.find((c) => c.key === "4")?.value).toBe(64);
    }
    const noInputs = measurements.replace(
      '<roa:averageVehicleSpeed accuracy="0.0">',
      '<roa:averageVehicleSpeed accuracy="0.0" numberOfInputValuesUsed="0">',
    );
    expect(parse(noInputs).readings[1]?.channels?.some((c) => c.key === "2")).toBe(false);
    const badFlow = measurements.replace(
      "<com:vehicleFlowRate>60</com:vehicleFlowRate>",
      "<com:dataError>true</com:dataError><com:vehicleFlowRate>60</com:vehicleFlowRate>",
    );
    expect(parse(badFlow).readings[1]?.volume).toBe(480);
  });

  it("keeps canonical site and channel identities after the endpoint switch", () => {
    const out = flows(feed, measurements, parseDatexSiteTable(table), {
      now: "2026-10-16T09:58:20Z",
      cadenceSec: 60,
    });
    expect(out.features.map((f) => f["id"])).toEqual([
      `oc:feature:nl-ndw-flow:${GAD}`,
      `oc:feature:nl-ndw-flow:${RWS}`,
    ]);
    expect(out.observations).toContainEqual(
      expect.objectContaining({
        property: "traffic.speed",
        result: { type: "quantity", value: 56, unit: "km/h" },
        subject: { kind: "feature", featureId: `oc:feature:nl-ndw-flow:${GAD}`, componentKey: "8" },
      }),
    );
  });

  it("streams nested physicalQuantity wrappers across arbitrary chunk boundaries", () => {
    const siteParser = createSiteTableParser();
    for (let i = 0; i < table.length; i += 7) siteParser.write(table.slice(i, i + 7));
    const sites = siteParser.close();
    expect(sites).toEqual(parseDatexSiteTable(table));
    const reader = createMeasuredDataParser(source, sites);
    for (let i = 0; i < measurements.length; i += 7) reader.write(measurements.slice(i, i + 7));
    expect(reader.close()).toEqual(parse());
  });

  it("refuses truncated v3 measurements rather than publishing a partial snapshot", () => {
    expect(() => parse(measurements.slice(0, -300))).toThrow("truncated");
  });
});
