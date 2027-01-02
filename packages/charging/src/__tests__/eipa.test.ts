import { __resetSkips, drainSkipped, type FeedPayloads } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { parseEipaStatus } from "../formats/eipa.js";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { chargingParser } from "./helpers/charging-parser.js";
import {
  type Component,
  components,
  connectorsOf,
  evsesOf,
  siteFor,
} from "./helpers/components.js";
import { byReadingId, fullAndStatus } from "./helpers/status-only.js";

// The documentation's example statuses are stamped 2026-07-29.
const FETCHED = "2026-07-29T04:00:00Z";

const parse = chargingParser("eipa", "pl-eipa-charging", FETCHED);

const site = siteFor("pl-eipa-charging");

type Envelope = { data: Record<string, unknown>[]; generated: string };
const json = (name: string) => JSON.parse(fixture(name).toString("utf8")) as Envelope;
const buffer = (doc: unknown) => Buffer.from(JSON.stringify(doc));

function payloads(edit?: (docs: Record<string, Envelope>) => void): FeedPayloads {
  const docs = {
    pools: json("eipa-pool.json"),
    stations: json("eipa-station.json"),
    points: json("eipa-point.json"),
    operators: json("eipa-operator.json"),
    dictionary: { data: [json("eipa-dictionary.json") as never], generated: "" } as Envelope,
    status: json("eipa-dynamic.json"),
  };
  edit?.(docs);
  const { dictionary, ...rest } = docs;
  return {
    ...Object.fromEntries(Object.entries(rest).map(([role, doc]) => [role, [buffer(doc)]])),
    // The served dictionary is its tables, without the other files' `data` array.
    dictionary: [buffer(dictionary.data[0])],
  };
}

describe("eipa", () => {
  beforeEach(() => __resetSkips());

  test("EIPA: a pool with two stations is one site; dynamic prices become an ad-hoc offer", () => {
    const out = parse(
      payloads((docs) => {
        docs["stations"]!.data.push({
          id: 23,
          pool_id: 2,
          type: "E",
          ts: "2026-06-01T14:51:51+02:00",
        });
        docs["points"]!.data.push({
          id: 19,
          code: "PL-2DT-E2NDPOINT",
          station_id: 23,
          connectors: [{ interfaces: [2], cable_attached: true, power: 50 }],
        });
      }),
    );
    // Pool 2 holds stations 22 and 23; the gas station's pool does not exist.
    expect(out.features).toHaveLength(2);
    const pool = site(out, "2");
    expect(evsesOf(pool).map((e) => e.key)).toEqual(["PL*2DT*E2NDPOINT", "PL*2DT*E9FX7M3CL"]);
    expect(evsesOf(pool)[1]).toMatchObject({
      externalIds: [{ scheme: "emi3:evse", id: "PL2DTE9FX7M3CL" }],
      details: { evseId: "PL*2DT*E9FX7M3CL" },
    });
    expect(pool).toMatchObject({
      name: [{ lang: "pl", text: "Centrum Handlowe ABC" }],
      operator: { name: [{ lang: "pl", text: "Operator stacji ładowania Sp. z o.o." }] },
      location: {
        geometry: { type: "Point", coordinates: [16.399548, 52.232128] },
        address: {
          street: "Rycerska",
          houseNumber: "9",
          postalCode: "61-047",
          city: "Poznań",
          country: "PL",
        },
      },
      // Payment 8 is "Płatne ładowanie, gotówka", cash. Beside a price, 1 ("Bezpłatne") is not kept.
      access: { authentication: ["rfid"], payment: ["cash"] },
      details: { directions: [{ lang: "pl", text: "Wejście od ul. Rycerskiej" }] },
    });

    // Point 18 asks 2.54 PLN per kWh, and 1.63 PLN per minute from a time it does not say.
    expect(out.offers).toHaveLength(2);
    const offer = out.offers.find((o) => (o["subject"] as { id: string }).id === pool?.["id"])!;
    expect(offer).toMatchObject({
      kind: "energy_tariff",
      tariffType: "ad_hoc",
      currency: "PLN",
      altText: [{ lang: "pl", text: "Promocja, 10 min ładowania za darmo; 1,63 zł/min" }],
      elements: [
        {
          components: [
            { type: "energy", price: { amount: "2.54", currency: "PLN" }, unit: "kW.h" },
          ],
        },
      ],
    });
    // The register states no VAT status, so the offer states none.
    expect(offer).not.toHaveProperty("priceIncludesVat");
    const refs = connectorsOf(pool, "PL*2DT*E9FX7M3CL").map((c) => c.details["tariffRefs"]);
    expect(refs).toHaveLength(7);
    expect(refs.every((r) => JSON.stringify(r) === JSON.stringify([offer["id"]]))).toBe(true);
    const unpriced = connectorsOf(pool, "PL*2DT*E2NDPOINT");
    expect(unpriced).toMatchObject([
      { key: "PL*2DT*E2NDPOINT/1.2", details: { standard: "CHADEMO", maxPowerKw: 50 } },
    ]);
    expect(unpriced[0]!.details).not.toHaveProperty("tariffRefs");
  });

  test("EIPA: every interface is a connector; a point's availability and occupancy are its status", () => {
    const out = parse(payloads());
    const pool = site(out, "2");
    expect(
      connectorsOf(pool, "PL*2DT*E9FX7M3CL").map((c) => [
        c.key,
        c.details["standard"],
        c.details["format"],
        c.details["maxPowerKw"],
      ]),
    ).toEqual([
      ["PL*2DT*E9FX7M3CL/1.5", "IEC_62196_T2", "cable", 7],
      ["PL*2DT*E9FX7M3CL/1.6", "IEC_62196_T2", "socket", 7],
      ["PL*2DT*E9FX7M3CL/2.1", "DOMESTIC_A", "socket", 57],
      ["PL*2DT*E9FX7M3CL/2.2", "CHADEMO", "socket", 57],
      ["PL*2DT*E9FX7M3CL/2.4", "IEC_62196_T2_COMBO", "socket", 57],
      ["PL*2DT*E9FX7M3CL/2.7", "IEC_62196_T1_COMBO", "socket", 57],
      ["PL*2DT*E9FX7M3CL/2.8", "IEC_62196_T3C", "socket", 57],
    ]);
    const states = out.observations.map((o) => [
      (o["subject"] as { componentKey: string }).componentKey,
      (o["result"] as { value: string }).value,
      (o["phenomenonTime"] as { instant: string }).instant,
    ]);
    expect(states).toEqual([
      // As of each status's own ts.
      ["PL*2DT*E9FX7M3CL", "available", "2026-07-29T03:38:58Z"],
      // Availability 0, "niedostępne": not available, not broken.
      ["PL*V1J*EUEXG3Z5O", "inoperative", "2026-07-29T02:59:00Z"],
    ]);
    const orlen = site(out, "3");
    expect(orlen).toMatchObject({
      operator: { name: [{ lang: "pl", text: "Orlen Charge & Drive Sp. z o.o." }] },
    });
  });

  test("EIPA: a status over thirty days old is no reading, and an occupied point is occupied", () => {
    const late = parse(payloads(), "2026-09-30T04:00:00Z");
    expect(late.observations).toEqual([]);
    const busy = parse(
      payloads((docs) => {
        const row = docs["status"]!.data[0] as { status: { status: number } };
        row.status.status = 0;
      }),
    );
    expect(busy.observations.map((o) => (o["result"] as { value: string }).value)).toEqual([
      "occupied",
      "inoperative",
    ]);
  });

  test("EIPA: the pool's operating hours become OSM hours; gas stations and unplaced pools are skipped", () => {
    const out = parse(
      payloads((docs) => {
        const pool = docs["pools"]!.data[0]!;
        pool["operating_hours"] = [
          { weekday: 1, from_time: "08:00", to_time: "20:00" },
          { weekday: 2, from_time: "08:00", to_time: "20:00" },
          { weekday: 6, from_time: "10:00", to_time: "14:00" },
        ];
        delete docs["pools"]!.data[1]!["latitude"];
      }),
    );
    expect(site(out, "2")).toMatchObject({
      openingHours: { osm: "Mo,Tu 08:00-20:00; Sa 10:00-14:00" },
    });
    expect(site(out, "3")).toBeUndefined();
    expect(drainSkipped("pl-eipa-charging")).toEqual({ no_geometry: 1 });
  });

  test("EIPA: the dynamic file alone, through the full parse's index, gives the full parse's readings", () => {
    const all = payloads();
    const { full, status } = fullAndStatus(
      "eipa",
      catalogFeed("pl-eipa-charging"),
      all,
      parseContext(FETCHED),
    );
    expect(full.observations.length).toBeGreaterThan(0);
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));

    const dynamic = json("eipa-dynamic.json");
    dynamic.data.push({ point_id: 999_999, status: { availability: 1, status: 1 } });
    const unknown = fullAndStatus(
      "eipa",
      catalogFeed("pl-eipa-charging"),
      all,
      parseContext(FETCHED),
      { status: [buffer(dynamic)] },
    );
    expect(unknown.status.observations).toEqual(status.observations);
    expect(unknown.status.rejected).toBe(status.rejected + 1);
  });

  test("EIPA: the Type 3A socket and China's GB/T parts are their OCPI standards", () => {
    const out = parse(
      payloads((docs) => {
        const tables = docs["dictionary"]!.data[0]!;
        (tables["connector_interface"] as unknown[]).push(
          { id: 23, name: "IEC-62196-T3A-F" },
          { id: 31, name: "CHINA-PART2" },
          { id: 32, name: "CHINA-PART3" },
        );
        docs["points"]!.data[1]!["connectors"] = [{ interfaces: [23, 31, 32], power: 22 }];
      }),
    );
    const orlen = site(out, "3");
    expect(
      components(orlen)
        .filter((c) => c.kind === "connector")
        .map((c) => c.details["standard"]),
    ).toEqual(["IEC_62196_T3A", "GBT_AC", "GBT_DC"]);
  });

  test("EIPA: operator contacts and code, province, photos, closures, modes and every method", () => {
    const out = parse(
      payloads((docs) => {
        const pool = docs["pools"]!.data[0]!;
        Object.assign(pool, {
          operating_hours: [{ weekday: 1, from_time: "08:00", to_time: "18:00" }],
          closing_hours: [
            { from_time: "2026-08-01T00:00:00+02:00", to_time: "2026-08-02T00:00:00+02:00" },
          ],
          images: [
            { uri: "https://eipa.example/pool.jpg", thumbnail_uri: "https://eipa.example/t.jpg" },
          ],
          operator_phone: "+48 22 000",
        });
        Object.assign(docs["stations"]!.data[0]!, {
          authentication_methods: [16, 32, 128, 1024, 8192],
          payment_methods: [8, 16, 32],
          images: [{ uri: "https://eipa.example/station.jpg" }],
        });
      }),
    );
    expect(drainSkipped("pl-eipa-charging")).toEqual({});
    const pool = site(out, "2");
    expect(pool?.["operator"]).not.toHaveProperty("email");
    expect(pool).toMatchObject({
      operator: {
        phone: "+48 22 000",
        ids: [{ scheme: "cpo", id: "PL-2DT", authority: "pl-eipa-charging" }],
      },
      location: { address: { region: "wielkopolskie" } },
      images: [
        {
          url: "https://eipa.example/pool.jpg",
          category: "site",
          thumbnail: "https://eipa.example/t.jpg",
        },
      ],
      openingHours: {
        osm: "Mo 08:00-18:00",
        exceptions: [{ start: "2026-07-31T22:00:00Z", end: "2026-08-01T22:00:00Z", open: false }],
      },
      access: {
        authentication: ["pin", "app", "plug_and_charge", "remote"],
        payment: ["cash", "prepaid_card", "other"],
      },
    });
    const point = evsesOf(pool)[0] as Component & { position?: unknown; images?: unknown };
    expect(point.position).toEqual({ type: "Point", coordinates: [16.399548, 52.232128] });
    expect(point.images).toEqual([
      { url: "https://eipa.example/station.jpg", category: "equipment" },
    ]);
    // Of the point's Mode 4 DC and Mode 3 AC three-phase, a Type 2 plug has the latter.
    expect(connectorsOf(pool, point.key)[0]?.details).toMatchObject({
      chargingModes: ["mode3"],
      powerType: "AC_3_PHASE",
    });
    // "Brak dostępu": not the public's; unknown method and price unit codes are counted.
    const closed = parse(
      payloads((docs) => {
        Object.assign(docs["stations"]!.data[0]!, { authentication_methods: [1, 4096] });
        (docs["status"]!.data[0]!["prices"] as unknown[]).push({ price: "3", unit: "h" });
      }),
    );
    expect(site(closed, "2")).toMatchObject({ access: { audience: "private" } });
    expect(drainSkipped("pl-eipa-charging")).toEqual({ unknown_value: 2 });
  });
});

describe("eipa, as served on 2026-12-30", () => {
  beforeEach(() => __resetSkips());

  const NOW = "2026-12-30T16:00:00Z";
  type Doc = { data: Record<string, unknown>[] };
  type Live = Record<"pool" | "station" | "point" | "operator" | "dynamic" | "dictionary", Doc>;
  type Row = { price?: string; unit?: string; literal: string; ts: string };

  function live(edit?: (docs: Live) => void) {
    const docs = JSON.parse(fixture("eipa-live.json").toString("utf8")) as Live;
    edit?.(docs);
    const files: FeedPayloads = {
      pools: [buffer(docs.pool)],
      stations: [buffer(docs.station)],
      points: [buffer(docs.point)],
      operators: [buffer(docs.operator)],
      dictionary: [buffer(docs.dictionary)],
      status: [buffer(docs.dynamic)],
    };
    return parse(files, NOW);
  }

  /** The offers of a site: each one's price components and text. */
  const prices = (out: ReturnType<typeof live>, id: string) =>
    out.offers
      .filter((o) => (o["subject"] as { id: string }).id === site(out, id)?.["id"])
      .map((o) => {
        const { elements, altText } = o as unknown as {
          elements: { components: { type: string; price: { amount: string } }[] }[];
          altText?: { lang: string; text: string }[];
        };
        return [
          elements.flatMap((e) => e.components.map((c) => `${c.type} ${c.price.amount}`)),
          altText?.[0]?.text,
        ];
      });
  const priceText = (out: ReturnType<typeof live>, id: string) =>
    (site(out, id)?.["details"] as { tariffText?: unknown } | undefined)?.tariffText;
  /** A one-point pool (84976) with these prices. */
  const priced = (rows: Row[], payment = [2]) =>
    live((docs) => {
      const station = docs.station.data.find((s) => s["pool_id"] === 84976)!;
      station["payment_methods"] = payment;
      const point = docs.point.data.find((p) => p["station_id"] === station["id"])!;
      docs.dynamic.data.find((d) => d["point_id"] === point["id"])!["prices"] = rows;
    });
  const row = (price: string | undefined, unit: string | undefined, literal = "", ts = NOW) => ({
    ...(price === undefined ? {} : { price }),
    ...(unit === undefined ? {} : { unit }),
    literal,
    ts,
  });

  test("the dictionary, served without a data array, names every plug", () => {
    const standards = live().features.flatMap((f) =>
      components(f)
        .filter((c) => c.kind === "connector")
        .map((c) => c.details["standard"]),
    );
    expect(standards.length).toBeGreaterThan(16);
    expect(standards).not.toContain("UNKNOWN");
    expect(drainSkipped("pl-eipa-charging")).toEqual({});
  });

  test("a price per minute, which does not say when it starts, is text and no component", () => {
    expect(prices(live(), "82881")).toEqual([[["energy 1.95"], "0,40 zł/min"]]);
  });

  test("of a list that grew over the years, the prices written last count", () => {
    expect(prices(live(), "96964")).toEqual([[["energy 2.4"], undefined]]);
  });

  test("two energy prices that name no plug are the site's text, not an offer", () => {
    const out = live();
    const id = "85853";
    // Its other point has one plug and one price.
    expect(prices(out, id).flatMap(([c]) => c)).toEqual(["energy 1.08"]);
    expect(priceText(out, id)).toEqual([
      {
        lang: "pl",
        text: expect.stringMatching(/^\d,\d\d zł\/kWh \(.*\); \d,\d\d zł\/kWh \(.*\)$/),
      },
    ]);
    // By day and by night, on one plug.
    const day = priced([row("3.00", "kWh", "DZIEŃ"), row("3.50", "kWh", "NOC")]);
    expect(prices(day, "84976")).toEqual([]);
    expect(priceText(day, "84976")).toEqual([
      { lang: "pl", text: "3,00 zł/kWh (DZIEŃ); 3,50 zł/kWh (NOC)" },
    ]);
  });

  test("a start fee is a flat price; a parking fee stays text", () => {
    expect(prices(live(), "109230")).toEqual([
      [["energy 2.69", "flat 1.48"], "0,20 zł/min (Opłata parkingowa)"],
    ]);
  });

  test("a price of 0 is free charging only where the register says so", () => {
    expect(prices(live(), "104899")).toEqual([
      [
        ["energy 1.79"],
        "Energia 1,79 zł/kWh; Minimalna kwota sesji: 2,00 zł; 0,50 zł/min (Bezczynność: 0,50 zł/min)",
      ],
    ]);
    // The third point is out of use: its words are the site's, its 0 no price.
    expect(prices(live(), "88945").flatMap(([c]) => c)).toEqual(["energy 3.09", "energy 3.19"]);
    expect(priceText(live(), "88945")).toEqual([{ lang: "pl", text: "Punkt wyłączony z użytku" }]);
    expect(prices(priced([row("0.00", "kWh")]), "84976")).toEqual([]);
    expect(prices(priced([row("0.00", "kWh")], [1]), "84976")).toEqual([[["energy 0"], undefined]]);
    expect(prices(priced([row("0.00", "kWh", "Bezpłatnie")]), "84976")).toEqual([
      [["energy 0"], "Bezpłatnie"],
    ]);
  });

  test("a price no charger asks, and a row without one, are no price", () => {
    // Point EPDOT0035's second price is 163.00 zł per kWh: which plug asks 1.50 is unknown.
    expect(prices(live(), "85063").flatMap(([c]) => c)).toEqual(["energy 1.08"]);
    expect(priceText(live(), "85063")).toEqual([
      { lang: "pl", text: "1,50 zł/kWh (0.50 zł/min (naliczany po 75 min))" },
    ]);
    expect(prices(priced([row("163.00", "kWh")]), "84976")).toEqual([]);
    expect(prices(priced([row(undefined, "kWh", "AC")]), "84976")).toEqual([]);
  });

  test("a suspended station is temporarily closed and has no live state", () => {
    const out = live();
    const closed = site(out, "105163");
    expect(closed).toMatchObject({ lifecycle: "temporarily_closed" });
    expect(evsesOf(closed)[0]).toMatchObject({ lifecycle: "temporarily_closed" });
    const read = out.observations.map((o) => (o["subject"] as { featureId: string }).featureId);
    expect(read).toContain(site(out, "84976")!["id"]);
    expect(read).not.toContain(closed!["id"]);
  });

  test("a day cut into parts that meet is open all day; a gap stays one", () => {
    expect(site(live(), "84976")).toMatchObject({ openingHours: { osm: "24/7" } });
    const gap = live((docs) => {
      docs.pool.data.find((p) => p["id"] === 84976)!["operating_hours"] = [
        { weekday: 1, from_time: "08:00", to_time: "11:59" },
        { weekday: 1, from_time: "13:00", to_time: "18:00" },
      ];
    });
    expect(site(gap, "84976")).toMatchObject({
      openingHours: { osm: "Mo 08:00-11:59,13:00-18:00" },
    });
  });

  test("a pool in one of its closures is temporarily closed, without weekly hours too", () => {
    const during = (from: string, to: string) =>
      live((docs) => {
        const pool = docs.pool.data.find((p) => p["id"] === 84976)!;
        pool["closing_hours"] = [{ from_time: from, to_time: to }];
        pool["operating_hours"] = [];
      });
    const now = during("2026-12-07T00:00:00+01:00", "2027-01-01T00:00:00+01:00");
    const id = site(now, "84976")!["id"];
    const read = (out: ReturnType<typeof live>) =>
      out.observations.filter((o) => (o["subject"] as { featureId: string }).featureId === id);
    expect(site(now, "84976")).toMatchObject({ lifecycle: "temporarily_closed" });
    expect(read(now)).toEqual([]);
    const over = during("2026-12-07T00:00:00+01:00", "2026-12-08T00:00:00+01:00");
    expect(site(over, "84976")).toMatchObject({ lifecycle: "operational" });
    expect(read(over)).toHaveLength(1);
  });

  test("a price its own words contradict leaves no offer, and its amount is not repeated", () => {
    const out = priced([
      row("1.91", "kWh", "0.50 zł/min (naliczany po 180 min)"),
      row("2.52", "min", "0.50 zł/min (naliczany po 75 min)"),
    ]);
    expect(prices(out, "84976")).toEqual([]);
    expect(priceText(out, "84976")).toEqual([
      {
        lang: "pl",
        text: "1,91 zł/kWh (0.50 zł/min (naliczany po 180 min)); 0.50 zł/min (naliczany po 75 min)",
      },
    ]);
  });

  test("a price above 0 called free of charge, as at pool 85906, is no offer", () => {
    const out = priced([row("2.11", "kWh", "Bezpłatnie")]);
    expect(prices(out, "84976")).toEqual([]);
    expect(priceText(out, "84976")).toEqual([{ lang: "pl", text: "2,11 zł/kWh (Bezpłatnie)" }]);
    // Free minutes contradict no price.
    const minutes = priced([row("2.45", "kWh"), row("0.50", "min", "15 min zadarmo")]);
    expect(prices(minutes, "84976")).toEqual([[["energy 2.45"], "0,50 zł/min (15 min zadarmo)"]]);
  });

  test("the status file alone, without a status, is an error", () => {
    const file = (doc: unknown) => ({ status: [buffer(doc)] });
    const read = (doc: unknown) =>
      parseEipaStatus(
        catalogFeed("pl-eipa-charging"),
        file(doc),
        parseContext(NOW),
        live().statusIndex!,
      );
    const { dynamic } = JSON.parse(fixture("eipa-live.json").toString("utf8")) as Live;
    expect(read(dynamic).observations.length).toBeGreaterThan(0);
    expect(() => read({ data: [] })).toThrow("EIPA: no records in status");
    const stateless = dynamic.data.map(({ status: _status, ...rest }) => rest);
    expect(() => read({ data: stateless })).toThrow("EIPA: no records in status");
  });

  test("free charging is no payment method beside a price; free parking keeps its 0", () => {
    const payment = (out: ReturnType<typeof live>) =>
      (site(out, "84976") as { access: { payment?: string[] } }).access.payment;
    const paid = priced([row("0.00", "min", "Cena za Parking"), row("1.00", "kWh")], [1, 4]);
    expect(payment(paid)).toEqual(["credit_card", "debit_card"]);
    expect(prices(paid, "84976")).toEqual([[["energy 1"], "0,00 zł/min (Cena za Parking)"]]);
    expect(payment(priced([row("0.00", "kWh")], [1]))).toEqual(["free"]);
    const wordless = priced([row("3.39", "kWh"), row("0.00", "min")]);
    expect(prices(wordless, "84976")).toEqual([[["energy 3.39"], "0,00 zł/min"]]);
  });

  test("of a point's modes, a direct current plug has the direct current one", () => {
    const out = live((docs) => {
      const station = docs.station.data.find((s) => s["pool_id"] === 84976)!;
      const point = docs.point.data.find((p) => p["station_id"] === station["id"])!;
      point["charging_solutions"] = [
        { mode: 6, power: 22 },
        { mode: 7, power: 50 },
      ];
      point["connectors"] = [
        { interfaces: [10], power: 22, cable_attached: false },
        { interfaces: [29], power: 50, cable_attached: true },
      ];
    });
    const details = components(site(out, "84976"))
      .filter((c) => c.kind === "connector")
      .map((c) => [c.details["standard"], c.details["powerType"], c.details["chargingModes"]]);
    expect(details).toEqual([
      ["IEC_62196_T2", "AC_3_PHASE", ["mode3"]],
      ["IEC_62196_T2_COMBO", "DC", ["mode4"]],
    ]);
  });

  test.each(["pool", "station", "point", "dynamic", "dictionary"] as const)(
    "%s served without its records is an error, not a register without them",
    (file) => {
      expect(() =>
        live((docs) => {
          docs[file] = { data: [] };
        }),
      ).toThrow(/EIPA: no records in|the EIPA dictionary lacks what it must hold/);
    },
  );

  test("points that no longer match their stations are an error; a pool without a point is no site", () => {
    const without = (keep: number) =>
      live((docs) => {
        const kept = new Set(docs.station.data.slice(0, keep).map((s) => s["id"]));
        docs.point.data = docs.point.data.filter((p) => kept.has(p["station_id"]));
      });
    expect(() => without(2)).toThrow("EIPA: only 2 of 9 stations have a point");
    expect(without(8).features).toHaveLength(8);
  });

  test("a point without a status has no reading", () => {
    const read = (out: ReturnType<typeof live>) =>
      out.observations.map((o) => (o["subject"] as { featureId: string }).featureId);
    const out = live((docs) => {
      const station = docs.station.data.find((s) => s["pool_id"] === 84976)!;
      const point = docs.point.data.find((p) => p["station_id"] === station["id"])!;
      delete docs.dynamic.data.find((d) => d["point_id"] === point["id"])!["status"];
    });
    expect(out.features).toHaveLength(9);
    expect(read(live())).toContain(site(out, "84976")!["id"]);
    expect(read(out)).not.toContain(site(out, "84976")!["id"]);
  });
});
