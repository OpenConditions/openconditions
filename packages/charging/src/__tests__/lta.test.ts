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
    const road = site(out, "123456123456,EVCO A");
    expect(road).toMatchObject({
      name: [{ lang: "en", text: "123 Road A" }],
      operator: { name: [{ lang: "en", text: "EVCO A" }] },
      location: {
        geometry: { type: "Point", coordinates: [103.123456, 1.123456] },
        address: { text: "123 Road A Singapore 123456", postalCode: "123456", country: "SG" },
      },
    });
    const energy = offer(out, "123456123456,EVCO A", "kWh-0.7");
    expect(energy).toMatchObject({
      kind: "energy_tariff",
      subject: { class: "feature", id: "oc:feature:sg-lta-charging:123456123456,EVCO A" },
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
        key: "R123456A-001/type-2",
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
    const avenue = site(out, "654321654321,EVCO B");
    expect(offer(out, "654321654321,EVCO B", "h-3")).toMatchObject({
      currency: "SGD",
      priceIncludesVat: true,
      elements: [
        { components: [{ type: "time", price: { amount: "3", currency: "SGD" }, unit: "h" }] },
      ],
    });
    // A charger's evIds, "individual charging points", are each a charge point with its plugs.
    const kwh = ["oc:offer:sg-lta-charging:654321654321,EVCO B:kWh-0.65"];
    const hour = ["oc:offer:sg-lta-charging:654321654321,EVCO B:h-3"];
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
      ["R654321B-001/ccs2", "IEC_62196_T2_COMBO", "dc", 50, kwh],
      ["R654321B-001/type-2", "IEC_62196_T2", "ac", 22, hour],
      ["R654321B-002", undefined, undefined, undefined, undefined],
      ["R654321B-002/ccs2", "IEC_62196_T2_COMBO", "dc", 50, kwh],
      ["R654321B-002/type-2", "IEC_62196_T2", "ac", 22, hour],
      ["R654321C-001", undefined, undefined, undefined, undefined],
      ["R654321C-001/type-2", "IEC_62196_T2", "ac", 22, hour],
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
      "oc:feature:sg-lta-charging:123456123456,EVCO A",
      "oc:feature:sg-lta-charging:654321654321,EVCO B",
    ]);
  });

  const ORDERS = [
    ["as listed", <T>(list: T[]) => list],
    ["reversed", <T>(list: T[]) => [...list].reverse()],
  ] as const;

  /** The guide's file with its first location listed again, under the same stated id. */
  const statedTwice = (change: (again: Record<string, unknown>) => void) => {
    const [first, ...others] = (
      JSON.parse(fixture("lta-batch.json").toString("utf8")) as { value: Record<string, unknown>[] }
    ).value;
    const again = structuredClone(first!);
    change(again);
    return [first!, again, ...others];
  };
  const point = (location: Record<string, unknown>) =>
    (
      location["chargingPoints"] as {
        evIds: { status: string }[];
        plugTypes: { price: unknown; chargingSpeed: unknown }[];
      }[]
    )[0]!;

  test.each(ORDERS)("LTA: a stated id listed twice alike is one location, %s", (_, order) => {
    const out = parse(Buffer.from(JSON.stringify(order(statedTwice(() => {})))));
    const once = parse();
    expect(site(out, "123456123456,EVCO A")).toEqual(site(once, "123456123456,EVCO A"));
    expect(out.offers).toHaveLength(once.offers.length);
    expect(states(out).sort()).toEqual(states(once).sort());
    expect(drainSkipped("sg-lta-charging")).toEqual({});
  });

  test.each(ORDERS)("LTA: a stated id listed twice gives no disputed status, %s", (_, order) => {
    const rows = statedTwice((again) => {
      point(again).evIds[0]!.status = "0";
    });
    const out = parse(Buffer.from(JSON.stringify(order(rows))));
    expect(states(out).map(([key]) => key)).not.toContain("R123456A-001");
    // What the two agree on stays, and so does the other location.
    expect(site(out, "123456123456,EVCO A")).toEqual(site(parse(), "123456123456,EVCO A"));
    expect(offer(out, "123456123456,EVCO A", "kWh-0.7")).toBeDefined();
    expect(out.observations).toHaveLength(3);
    expect(drainSkipped("sg-lta-charging")).toEqual({ malformed: 1 });
  });

  test("LTA: a location listed twice reads alike in either order", () => {
    const rows = statedTwice((again) => {
      Object.assign(again, { name: "Another name", address: "9 Road B Singapore 123456" });
      Object.assign(point(again), { position: "L9" });
      Object.assign(point(again).plugTypes[0]!, { price: "0.9", chargingSpeed: "99" });
    });
    const [listed, reversed] = ORDERS.map(([, order]) =>
      parse(Buffer.from(JSON.stringify(order(rows)))),
    );
    const byId = (list: Record<string, unknown>[]) =>
      [...list].sort((a, b) => String(a["id"]).localeCompare(String(b["id"])));
    expect(byId(reversed!.features)).toEqual(byId(listed!.features));
    expect(byId(reversed!.offers)).toEqual(byId(listed!.offers));
    expect(states(reversed!).sort()).toEqual(states(listed!).sort());
    const plug = components(site(listed!, "123456123456,EVCO A")).find(
      (c) => c.kind === "connector",
    );
    expect(plug!.details).not.toHaveProperty("maxPowerKw");
    expect(plug!.details).not.toHaveProperty("tariffRefs");
  });

  describe("the live file", () => {
    type Doc = { LastUpdatedTime?: string; evLocationsData: Record<string, unknown>[] };
    const live = () => JSON.parse(fixture("lta-batch-live.json").toString("utf8")) as Doc;
    const read = (doc: unknown) => parse(Buffer.from(JSON.stringify(doc)));
    const UPDATED = "2026-10-06T02:55:00Z";

    test("LTA: evLocationsData without location ids gives the ids the guide describes", () => {
      const out = read(live());
      expect(out.features.map((f) => f["id"])).toEqual([
        "oc:feature:sg-lta-charging:123456123456,EVCO A",
        "oc:feature:sg-lta-charging:654321054321,EVCO B",
      ]);
      expect(site(out, "654321054321,EVCO B")).toMatchObject({
        operator: { name: [{ lang: "en", text: "EVCO B" }] },
        location: { address: { postalCode: "054321", country: "SG" } },
        openingHours: { osm: "24/7", twentyFourSeven: true },
      });
    });

    test("LTA: evIds under a plug type have that plug, its current and its powerRating in kW", () => {
      const out = read(live());
      expect(
        components(site(out, "654321054321,EVCO B")).map((c) => [
          c.key,
          c.details["standard"],
          c.details["current"],
          c.details["maxPowerKw"],
          c.details["tariffRefs"],
        ]),
      ).toEqual([
        ["R654321B-001", undefined, undefined, undefined, undefined],
        [
          "R654321B-001/ccs2",
          "IEC_62196_T2_COMBO",
          "dc",
          50,
          ["oc:offer:sg-lta-charging:654321054321,EVCO B:kWh-0.65"],
        ],
        ["R654321B-002", undefined, undefined, undefined, undefined],
        ["R654321B-002/type-2", "IEC_62196_T2", "ac", 22, undefined],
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

    /** The file's two locations under the first one's longitude and postal code. */
    const sharingAnId = (latitude?: unknown) => {
      const [first, second] = live().evLocationsData as [
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      const { longtitude, postalCode } = first;
      return [
        first,
        { ...second, longtitude, postalCode, ...(latitude === undefined ? {} : { latitude }) },
      ];
    };

    test.each(ORDERS)("LTA: records at one place are one location, %s", (_, order) => {
      // The second part's latitude is some 5 m off the first's.
      const parts = sharingAnId(1.1235);
      for (const part of parts) {
        for (const charger of part["chargingPoints"] as { operator: string }[]) {
          charger.operator = "EVCO A";
        }
      }
      const out = read({ ...live(), evLocationsData: order(parts) });
      expect(out.features).toHaveLength(1);
      expect(
        components(site(out, "123456123456,EVCO A"))
          .filter((c) => c.kind === "evse")
          .map((c) => c.key),
      ).toEqual(["R123456A-001", "R654321B-001", "R654321B-002"]);
      expect(drainSkipped("sg-lta-charging")).toEqual({});
    });

    test.each(ORDERS)("LTA: one id at two distant latitudes is neither place, %s", (_, order) => {
      const out = read({ ...live(), evLocationsData: order(sharingAnId()) });
      expect(out.features).toEqual([]);
      expect(out.observations).toEqual([]);
      expect(out.offers).toEqual([]);
      expect(drainSkipped("sg-lta-charging")).toEqual({ malformed: 2 });
    });

    /** The first location with its one charge point listed again, under another charger. */
    const listedTwice = (status: string, price: string) => {
      const location = live().evLocationsData[0] as {
        chargingPoints: { plugTypes: { price: string; evIds: { status: string }[] }[] }[];
      };
      const again = structuredClone(location.chargingPoints[0]!);
      again.plugTypes[0]!.price = price;
      again.plugTypes[0]!.evIds[0]!.status = status;
      return { location, chargers: [location.chargingPoints[0]!, again] };
    };

    test.each(ORDERS)("LTA: a charge point listed twice alike is read once, %s", (_, order) => {
      const { location, chargers } = listedTwice("1", "0.7");
      const out = read({
        ...live(),
        evLocationsData: [{ ...location, chargingPoints: order(chargers) }],
      });
      expect(states(out)).toEqual([["R123456A-001", "available", UPDATED]]);
      expect(out.offers).toHaveLength(1);
      expect(drainSkipped("sg-lta-charging")).toEqual({});
    });

    test.each(ORDERS)(
      "LTA: chargers that disagree on a point give neither its status nor its price, %s",
      (_, order) => {
        const { location, chargers } = listedTwice("0", "0.9");
        const out = read({
          ...live(),
          evLocationsData: [{ ...location, chargingPoints: order(chargers) }],
        });
        expect(out.observations).toEqual([]);
        const plugs = components(site(out, "123456123456,EVCO A")).filter(
          (c) => c.kind === "connector",
        );
        expect(plugs).toHaveLength(1);
        expect(plugs[0]!.details).not.toHaveProperty("tariffRefs");
        expect(out.offers).toEqual([]);
        expect(drainSkipped("sg-lta-charging")).toEqual({ malformed: 1 });
      },
    );

    test.each(ORDERS)("LTA: plugs that disagree on their point give no status, %s", (_, order) => {
      const location = live().evLocationsData[1] as {
        chargingPoints: { plugTypes: { evIds: { evCpId: string; status: string }[] }[] }[];
      };
      const charger = location.chargingPoints[0]!;
      charger.plugTypes[0]!.evIds = [{ evCpId: "R654321B-001", status: "0" }];
      charger.plugTypes[1]!.evIds = [{ evCpId: "R654321B-001", status: "1" }];
      charger.plugTypes = order(charger.plugTypes);
      const out = read({ ...live(), evLocationsData: [location] });
      expect(
        components(site(out, "654321054321,EVCO B")).filter((c) => c.kind === "evse"),
      ).toHaveLength(1);
      expect(out.observations).toEqual([]);
      expect(drainSkipped("sg-lta-charging")).toEqual({ malformed: 1 });
    });

    test("LTA: a free plug is a flat price of zero, whether or not it writes the 0", () => {
      for (const price of ["0", ""]) {
        const doc = live();
        const location = doc.evLocationsData[0] as {
          chargingPoints: { plugTypes: { price: string; priceType: string }[] }[];
        };
        Object.assign(location.chargingPoints[0]!.plugTypes[0]!, { price, priceType: "free" });
        const out = read(doc);
        const free = offer(out, "123456123456,EVCO A", "free");
        expect(free).toMatchObject({
          currency: "SGD",
          elements: [{ components: [{ type: "flat", price: { amount: "0", currency: "SGD" } }] }],
        });
        const plug = components(site(out, "123456123456,EVCO A")).find(
          (c) => c.kind === "connector",
        );
        expect(plug!.details["tariffRefs"]).toEqual([free!["id"]]);
        expect(drainSkipped("sg-lta-charging")).toEqual({});
      }
    });

    test("LTA: a free plug with a price has no tariff, and an unknown price type is counted", () => {
      const doc = live();
      const [first, second] = doc.evLocationsData as {
        chargingPoints: { plugTypes: { priceType: string }[] }[];
      }[];
      first!.chargingPoints[0]!.plugTypes[0]!.priceType = "free";
      second!.chargingPoints[0]!.plugTypes[0]!.priceType = "session";
      expect(read(doc).offers).toEqual([]);
      expect(drainSkipped("sg-lta-charging")).toEqual({ unknown_value: 1 });
    });

    /** The first location with a second charger, run by `operator`. */
    const sharedLocation = (operator: string) => {
      const [first, second] = live().evLocationsData as { chargingPoints: object[] }[];
      const other = { ...second!.chargingPoints[0]!, operator };
      return { location: first!, chargers: [first!.chargingPoints[0]!, other] };
    };

    test.each(ORDERS)("LTA: two operators at one location have a site each, %s", (_, order) => {
      const { location, chargers } = sharedLocation("EVCO B");
      const out = read({
        ...live(),
        evLocationsData: [{ ...location, chargingPoints: order(chargers) }],
      });
      const of = (id: string) => ({
        operator: (site(out, id) as { operator?: { name: { text: string }[] } }).operator?.name[0]
          ?.text,
        evses: components(site(out, id))
          .filter((c) => c.kind === "evse")
          .map((c) => c.key),
      });
      expect(out.features).toHaveLength(2);
      expect(of("123456123456,EVCO A")).toEqual({ operator: "EVCO A", evses: ["R123456A-001"] });
      expect(of("123456123456,EVCO B")).toEqual({
        operator: "EVCO B",
        evses: ["R654321B-001", "R654321B-002"],
      });
      // Each status and each price is on its own operator's site.
      for (const o of out.observations) {
        const { featureId, componentKey } = o["subject"] as Record<string, string>;
        const home = out.features.find((f) => f["id"] === featureId)!;
        expect(components(home).map((c) => c.key)).toContain(componentKey);
      }
      for (const o of out.offers) {
        const home = out.features.find((f) => f["id"] === (o["subject"] as { id: string }).id)!;
        expect(components(home).flatMap((c) => c.details["tariffRefs"] ?? [])).toContain(o["id"]);
      }
      expect(out.observations).toHaveLength(3);
      expect(out.offers).toHaveLength(2);
    });

    test("LTA: an operator that comes or goes changes no other operator's site", () => {
      const { location, chargers } = sharedLocation("EVCO B");
      const unnamed = { ...chargers[1]!, operator: "", plugTypes: [] };
      const sites = (list: object[]) => {
        const out = read({ ...live(), evLocationsData: [{ ...location, chargingPoints: list }] });
        return Object.fromEntries(out.features.map((f) => [f["id"], components(f)]));
      };
      const [a, b, none] = [chargers[0]!, chargers[1]!, unnamed].map((c) => sites([c]));
      expect(Object.keys({ ...a, ...b, ...none })).toEqual([
        "oc:feature:sg-lta-charging:123456123456,EVCO A",
        "oc:feature:sg-lta-charging:123456123456,EVCO B",
        "oc:feature:sg-lta-charging:123456123456",
      ]);
      expect(sites([...chargers, unnamed])).toMatchObject({ ...a, ...b });
      expect(Object.keys(sites([...chargers, unnamed]))).toHaveLength(3);
      expect(sites([chargers[0]!, unnamed])).toMatchObject(a!);
    });

    test.each(ORDERS)("LTA: conflicting owners cannot share prices or status, %s", (_, order) => {
      const { location, chargers } = sharedLocation("EVCO B");
      const plug = (plugType: string, extra: object, observation: object) => ({
        plugType,
        ...extra,
        evIds: [{ evCpId: "shared", ...observation }],
      });
      const a = { operator: "EVCO A", plugTypes: [plug("Type 2", {}, {})] };
      const b = {
        operator: "EVCO B",
        plugTypes: [plug("CCS2", { price: "0.7", priceType: "kWh" }, { status: "1" })],
      };
      const out = read({
        ...live(),
        evLocationsData: [{ ...location, chargingPoints: order([a, b, chargers[1]!]) }],
      });
      const alone = read({
        ...live(),
        evLocationsData: [{ ...location, chargingPoints: [chargers[1]!] }],
      });
      expect(out.features).toEqual(alone.features);
      expect(out.observations).toEqual(alone.observations);
      expect(out.offers).toEqual(alone.offers);
      expect(drainSkipped("sg-lta-charging")).toEqual({ malformed: 1 });
    });

    test.each(ORDERS)("LTA: disputed ownership leaves no empty sites, %s", (_, order) => {
      const { location, chargers } = listedTwice("0", "0.7");
      const rival = { ...chargers[1]!, operator: "EVCO B" };
      const out = read({
        ...live(),
        evLocationsData: [{ ...location, chargingPoints: order([chargers[0]!, rival]) }],
      });
      expect(out.features).toEqual([]);
      expect(out.offers).toEqual([]);
      expect(out.observations).toEqual([]);
      expect(drainSkipped("sg-lta-charging")).toEqual({ malformed: 1 });
    });

    test.each(ORDERS)(
      "LTA: an unnamed listing does not displace or enrich a named owner, %s",
      (_, order) => {
        const { location, chargers } = listedTwice("0", "0.7");
        const only = (chargingPoints: object[]) =>
          read({ ...live(), evLocationsData: [{ ...location, chargingPoints }] });
        const named = chargers[0]!;
        const unknown = { ...chargers[1]!, operator: "" };
        const unique = { operator: "", id: "another", status: "1" };
        const expected = only([named, unique]);
        expect(only(order([named, unknown, unique]))).toEqual(expected);
        expect(drainSkipped("sg-lta-charging")).toEqual({ malformed: 1 });
      },
    );

    test("LTA: a location without chargers is counted and omitted", () => {
      const { location } = sharedLocation("EVCO A");
      const out = read({ ...live(), evLocationsData: [{ ...location, chargingPoints: [] }] });
      expect(out.features).toEqual([]);
      expect(drainSkipped("sg-lta-charging")).toEqual({ malformed: 1 });
    });

    test("LTA: anonymous charge point keys stay local to their site", () => {
      const { location } = sharedLocation("EVCO B");
      const anon = (operator: string) => ({
        operator,
        status: "1",
        plugTypes: [{ plugType: "Type 2" }],
      });
      const parseSites = (...chargingPoints: object[]) =>
        read({ ...live(), evLocationsData: [{ ...location, chargingPoints }] });
      const a = anon("EVCO A");
      const b = anon("EVCO B");
      const together = parseSites(a, b);
      const onlyB = parseSites(b);
      expect(site(together, "123456123456,EVCO B")).toEqual(site(onlyB, "123456123456,EVCO B"));
      expect(together.observations).toEqual([...parseSites(a).observations, ...onlyB.observations]);
      expect(together.observations).toHaveLength(2);
      const anonymous = { ...a, position: "Z" };
      const first = { ...a, id: "named", position: "A" };
      expect(parseSites(first, anonymous).observations).toEqual(
        expect.arrayContaining(parseSites(anonymous).observations),
      );
      const named = { ...a, id: "123456123456-1" };
      const collision = parseSites(a, named);
      expect(
        components(site(collision, "123456123456,EVCO A")).filter((c) => c.kind === "evse"),
      ).toHaveLength(2);
    });

    test("LTA: the order of a point's plugs changes no connector", () => {
      const [first] = live().evLocationsData as { chargingPoints: Record<string, unknown>[] }[];
      const evIds = [{ evCpId: "R1", status: "1" }];
      const plug = (plugType: string, powerRating: string) => ({ plugType, powerRating, evIds });
      const connectors = (plugTypes: object[]) => {
        const chargingPoints = [{ ...first!.chargingPoints[0]!, plugTypes }];
        const out = read({ ...live(), evLocationsData: [{ ...first!, chargingPoints }] });
        return Object.fromEntries(
          components(site(out, "123456123456,EVCO A"))
            .filter((c) => c.kind === "connector")
            .map((c) => [c.key, c.details["maxPowerKw"]]),
        );
      };
      const plugs = [
        plug("Type 2", "7.4"),
        plug("CCS2", "50"),
        plug("Type 2", "22"),
        plug("", "3"),
      ];
      const expected = connectors(plugs);
      expect(Object.keys(expected).sort()).toEqual([
        "R1/ccs2",
        "R1/plug",
        "R1/type-2",
        "R1/type-2-2",
      ]);
      expect(connectors([...plugs].reverse())).toEqual(expected);
      // A new type leaves the others' ids alone.
      expect(connectors([plug("CHAdeMO", "50"), ...plugs])).toMatchObject(expected);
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
