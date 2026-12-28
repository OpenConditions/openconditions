import { __resetSkips, drainSkipped, type ParseOutput } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { fixture } from "./helpers/charging-feed.js";
import { chargingParser } from "./helpers/charging-parser.js";
import { components, siteFor } from "./helpers/components.js";

const FETCHED = "2026-10-06T03:00:00Z";

const parsePayloads = chargingParser("lta", "sg-lta-charging", FETCHED, 300);
const parse = (body: Buffer = fixture("lta-batch.json")) => parsePayloads({ main: [body] });

const site = siteFor("sg-lta-charging");
const offer = (out: ParseOutput, station: string, tariff: string) =>
  out.offers.find((o) => o["id"] === `oc:offer:sg-lta-charging:${station}:${tariff}`);
const states = (out: ParseOutput) =>
  out.observations.map((o) => [
    (o["subject"] as { featureId: string; componentKey: string }).componentKey,
    (o["result"] as { value: string }).value,
    (o["phenomenonTime"] as { instant: string }).instant,
  ]);

beforeEach(() => __resetSkips());

describe("lta", () => {
  test("LTA: per-kWh prices become an SGD energy offer including VAT", () => {
    const out = parse();
    const road = site(out, "123456123456");
    expect(road).toMatchObject({
      name: [{ lang: "en", text: "123 Road A" }],
      operator: { name: [{ lang: "en", text: "EVCO A" }] },
      location: {
        geometry: { type: "Point", coordinates: [103.123456, 1.123456] },
        address: { text: "123 Road A Singapore 123456", postalCode: "123456", country: "SG" },
      },
    });
    const energy = offer(out, "123456123456", "kWh-0.7");
    expect(energy).toMatchObject({
      kind: "energy_tariff",
      subject: { class: "feature", id: "oc:feature:sg-lta-charging:123456123456" },
      currency: "SGD",
      priceIncludesVat: true,
      elements: [
        {
          components: [{ type: "energy", price: { amount: "0.7", currency: "SGD" }, unit: "kW.h" }],
        },
      ],
    });
    expect(components(road)).toEqual([
      {
        key: "R123456A-001",
        kind: "evse",
        physicalReference: "L1 Lot 123",
        details: { kind: "evse", v: 1 },
      },
      {
        key: "R123456A-001/1",
        parentKey: "R123456A-001",
        kind: "connector",
        details: {
          kind: "connector",
          v: 1,
          standard: "IEC_62196_T2",
          current: "ac",
          maxPowerKw: 7.4,
          tariffRefs: [energy?.["id"]],
        },
      },
    ]);
  });

  test("LTA: per-hour prices are a time offer; each evId is a charge point read by its own status", () => {
    const out = parse();
    const avenue = site(out, "654321654321");
    expect(offer(out, "654321654321", "h-3")).toMatchObject({
      currency: "SGD",
      priceIncludesVat: true,
      elements: [
        { components: [{ type: "time", price: { amount: "3", currency: "SGD" }, unit: "h" }] },
      ],
    });
    // A charger's evIds, "individual charging points", are each a charge point with its plugs.
    const kwh = ["oc:offer:sg-lta-charging:654321654321:kWh-0.65"];
    const hour = ["oc:offer:sg-lta-charging:654321654321:h-3"];
    expect(
      components(avenue).map((c) => [
        c.key,
        c.details["standard"],
        c.details["current"],
        c.details["maxPowerKw"],
        c.details["tariffRefs"],
      ]),
    ).toEqual([
      ["R654321B-001", undefined, undefined, undefined, undefined],
      ["R654321B-001/1", "IEC_62196_T2_COMBO", "dc", 50, kwh],
      ["R654321B-001/2", "IEC_62196_T2", "ac", 22, hour],
      ["R654321B-002", undefined, undefined, undefined, undefined],
      ["R654321B-002/1", "IEC_62196_T2_COMBO", "dc", 50, kwh],
      ["R654321B-002/2", "IEC_62196_T2", "ac", 22, hour],
      ["R654321C-001", undefined, undefined, undefined, undefined],
      ["R654321C-001/1", "IEC_62196_T2", "ac", 22, hour],
    ]);
    expect(states(out)).toEqual([
      ["R123456A-001", "available", FETCHED],
      // Each point by its own status: one occupied, one free.
      ["R654321B-001", "occupied", FETCHED],
      ["R654321B-002", "available", FETCHED],
      // Not available covers out of order, inoperative and unknown alike.
      ["R654321C-001", "unknown", FETCHED],
    ]);
    expect(out.offers).toHaveLength(3);
    expect(avenue).toMatchObject({ openingHours: { osm: "24/7", twentyFourSeven: true } });
  });

  test("LTA: an empty status is not available, and a charger without evIds is its own point", () => {
    const doc = JSON.parse(fixture("lta-batch.json").toString("utf8")) as {
      value: { chargingPoints: Record<string, unknown>[] }[];
    };
    const charger = doc.value[0]!.chargingPoints[0]!;
    (charger["evIds"] as { status: string }[])[0]!.status = "";
    const charger2 = doc.value[1]!.chargingPoints[1]!;
    delete charger2["evIds"];
    charger2["status"] = "0";
    const read = states(parse(Buffer.from(JSON.stringify(doc))));
    expect(read).toContainEqual(["R123456A-001", "unknown", FETCHED]);
    expect(read).toContainEqual(["R654321C", "occupied", FETCHED]);
  });

  test("LTA: 0 is occupied, which says no more than that the point is in use", () => {
    const doc = JSON.parse(fixture("lta-batch.json").toString("utf8")) as {
      value: { chargingPoints: { evIds: { status: string }[] }[] }[];
    };
    // The charger's one evId is the charge point.
    doc.value[0]!.chargingPoints[0]!.evIds[0]!.status = "0";
    expect(states(parse(Buffer.from(JSON.stringify(doc))))[0]).toEqual([
      "R123456A-001",
      "occupied",
      FETCHED,
    ]);
  });

  test("LTA: the batch file may be a bare list", () => {
    const doc = JSON.parse(fixture("lta-batch.json").toString("utf8")) as { value: unknown[] };
    const out = parse(Buffer.from(JSON.stringify(doc.value)));
    expect(out.features.map((f) => f["id"])).toEqual([
      "oc:feature:sg-lta-charging:123456123456",
      "oc:feature:sg-lta-charging:654321654321",
    ]);
  });

  describe("the live file", () => {
    type Doc = { LastUpdatedTime?: string; evLocationsData: Record<string, unknown>[] };
    const live = () => JSON.parse(fixture("lta-batch-live.json").toString("utf8")) as Doc;
    const read = (doc: unknown) => parse(Buffer.from(JSON.stringify(doc)));
    const UPDATED = "2026-10-06T02:55:00Z";

    test("LTA: evLocationsData without location ids gives the ids the guide describes", () => {
      const out = read(live());
      expect(out.features.map((f) => f["id"])).toEqual([
        "oc:feature:sg-lta-charging:123456123456",
        "oc:feature:sg-lta-charging:654321054321",
      ]);
      expect(site(out, "654321054321")).toMatchObject({
        operator: { name: [{ lang: "en", text: "EVCO B" }] },
        location: { address: { postalCode: "054321", country: "SG" } },
        openingHours: { osm: "24/7", twentyFourSeven: true },
      });
    });

    test("LTA: evIds under a plug type have that plug, its current and its powerRating in kW", () => {
      const out = read(live());
      expect(
        components(site(out, "654321054321")).map((c) => [
          c.key,
          c.details["standard"],
          c.details["current"],
          c.details["maxPowerKw"],
          c.details["tariffRefs"],
        ]),
      ).toEqual([
        ["R654321B-001", undefined, undefined, undefined, undefined],
        [
          "R654321B-001/1",
          "IEC_62196_T2_COMBO",
          "dc",
          50,
          ["oc:offer:sg-lta-charging:654321054321:kWh-0.65"],
        ],
        ["R654321B-002", undefined, undefined, undefined, undefined],
        ["R654321B-002/1", "IEC_62196_T2", "ac", 22, undefined],
      ]);
    });

    test("LTA: statuses are as of LastUpdatedTime, Singapore time, or the fetch without it", () => {
      const expected = (at: string) => [
        ["R123456A-001", "available", at],
        ["R654321B-001", "occupied", at],
        ["R654321B-002", "unknown", at],
      ];
      expect(states(read(live()))).toEqual(expected(UPDATED));
      const { LastUpdatedTime: _, ...undated } = live();
      expect(states(read(undated))).toEqual(expected(FETCHED));
    });

    test("LTA: the list may be wrapped in value", () => {
      expect(read({ value: live() })).toEqual(read(live()));
    });

    test("LTA: records that share a derived id are one location with the chargers of both", () => {
      const doc = live();
      const [first, second] = doc.evLocationsData;
      const at = { longtitude: first!["longtitude"], postalCode: first!["postalCode"] };
      doc.evLocationsData = [first!, { ...second!, ...at }];
      const out = read(doc);
      expect(out.features).toHaveLength(1);
      expect(
        components(site(out, "123456123456"))
          .filter((c) => c.kind === "evse")
          .map((c) => c.key),
      ).toEqual(["R123456A-001", "R654321B-001", "R654321B-002"]);
    });

    test("LTA: a charge point listed in both parts of a location is read once", () => {
      const doc = live();
      const [first] = doc.evLocationsData;
      const again = structuredClone(first!) as {
        chargingPoints: { plugTypes: { evIds: { status: string }[] }[] }[];
      };
      again.chargingPoints[0]!.plugTypes[0]!.evIds[0]!.status = "0";
      doc.evLocationsData = [first!, again];
      const out = read(doc);
      expect(out.features).toHaveLength(1);
      expect(states(out)).toEqual([["R123456A-001", "available", UPDATED]]);
    });

    test("LTA: a location with neither an id nor a postal code is malformed", () => {
      const doc = live();
      doc.evLocationsData[0]!["postalCode"] = "";
      doc.evLocationsData[0]!["address"] = "123 Road A";
      expect(read(doc).features).toHaveLength(1);
      expect(drainSkipped("sg-lta-charging")).toEqual({ malformed: 1 });
    });
  });
});
