import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  connectorPowerKw,
  decodeOcpiList,
  normaliseEmi3,
  normaliseLocation,
  normaliseTariff,
  OcpiDecodeError,
  type OcpiLocation,
  type OcpiTariff,
  ocpiListEntries,
} from "../index.js";

const fixture = (name: string): Buffer =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

const json = (name: string): unknown => JSON.parse(fixture(name).toString("utf8"));

describe("decodeOcpiList", () => {
  test("an OCPI envelope, a bare array and an OCPDB page decode to the same locations", () => {
    const ndw = json("ndw-locations.json") as unknown[];
    const bare = decodeOcpiList<unknown>(Buffer.from(JSON.stringify(ndw)));
    const envelope = decodeOcpiList<unknown>(
      Buffer.from(
        JSON.stringify({ data: ndw, status_code: 1000, status_message: "Success", timestamp: "x" }),
      ),
    );
    const page = decodeOcpiList<unknown>(
      Buffer.from(JSON.stringify({ items: ndw, total_count: 4, next_offset: null })),
    );
    expect(bare).toHaveLength(4);
    expect(envelope).toEqual(bare);
    expect(page).toEqual(bare);
    const locations: OcpiLocation[] = bare.map(normaliseLocation);
    expect(locations[0]?.evses[0]?.status).toBe("CHARGING");
  });

  test("the Lithuanian envelope on the wire decodes to its data", () => {
    const list = decodeOcpiList<{ id: number }>(fixture("lt-locations.json"));
    expect(list.map((l) => l.id)).toEqual([258, 440, 278]);
  });

  test("an OCPI failure status, a non-list body and invalid JSON are rejected", () => {
    expect(() =>
      decodeOcpiList(Buffer.from(JSON.stringify({ status_code: 2001, data: [] }))),
    ).toThrow(/2001/);
    expect(() => decodeOcpiList(Buffer.from(JSON.stringify({ data: { id: 1 } })))).toThrow(/list/);
    expect(() => decodeOcpiList(Buffer.from("<html>"))).toThrow();
  });

  test.each([
    "[]",
    " [ ] \n",
    '[1, -2.5e3 ,true,null,"a"]',
    '[{"a":"]},[{\\"\\\\"},[[],{}] , {"é":"\\u00e9 ☃ 😀"}]',
    '{"data":[]}',
    '{ "data" : [ {"id":1} , {"id":2} ] , "status_code" : 1000 }',
    '{"d\\u0061ta":[1]}',
    '{"data":[1],"data":[2]}',
    '{"data":null,"items":[3]}',
    '{"items":[3],"data":[4]}',
    '{"meta":{"data":[9]},"data":[5]}',
  ])("%s decodes to the records JSON.parse reads", (body) => {
    const parsed = JSON.parse(body);
    const expected = Array.isArray(parsed) ? parsed : (parsed.data ?? parsed.items);
    const entries = [...ocpiListEntries<unknown>(Buffer.from(body))];
    expect(entries.map((e) => e.value)).toEqual(expected);
    expect(entries.map((e) => JSON.parse(e.bytes.toString("utf8")))).toEqual(expected);
  });

  test.each([
    "",
    " ",
    "[",
    "[1",
    "[1,",
    "[1,]",
    "[,1]",
    "[1 2]",
    "[1]]",
    "[1] x",
    "[}",
    "[{]}]",
    '["a',
    '["a\\"]',
    "[tru]",
    "[1}",
    '{"data":[1]',
    '{"data":[1],}',
    '{"data":[1]} x',
    '{"data" [1]}',
    "{data:[1]}",
    '{"data":[1,]}',
    '{"data":[1],"meta":}',
    '{"data":,"data":[1]}',
    '{"data":[1],"meta":nul}',
    '{"data":[1],"items":[1,,2]}',
    "\uFEFF\uFEFF[]",
  ])("%j, which JSON.parse refuses, is refused", (body) => {
    expect(() => JSON.parse(body)).toThrow();
    expect(() => decodeOcpiList(Buffer.from(body))).toThrow(OcpiDecodeError);
  });

  test("a byte order mark before a body is none of it", () => {
    for (const body of ["[1]", '{"data":[1]}', ' {"items":[1]}'])
      expect(decodeOcpiList(Buffer.from(`\uFEFF${body}`))).toEqual([1]);
  });

  /** What reading the whole body with one `JSON.parse` gives, undefined when it is refused. */
  function parsedWhole(body: Buffer): unknown[] | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8").replace(/^\uFEFF/, ""));
    } catch {
      return undefined;
    }
    if (Array.isArray(parsed)) return parsed;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { status_code: status, data, items } = parsed as Record<string, unknown>;
    if (typeof status === "number" && (status < 1000 || status >= 2000)) return undefined;
    return [data, items].find((list) => Array.isArray(list));
  }

  test.each([
    '[{"id":1,"a":[1,"x\\"]"]}, {"b":{}} ,null,-1.5e3]',
    '{"data":[{"a":"\\\\"},2],"status_code":1000,"m":"é"}',
    '{"items":[1,[2]],"data":null,"status_code":1000}',
  ])("%s damaged at any byte is read or refused as JSON.parse does", (seed) => {
    const bytes = Buffer.from(seed);
    const damage = [
      ...['"', "\\", ",", ":", "[", "]", "{", "}", " ", "\n", "\0", "1", "a", "null", '"data":'],
      ...['"items":[3],', "\uFEFF"],
    ].map((text) => Buffer.from(text));
    // Bytes that are no UTF-8: a stray one, and the head of a cut sequence.
    damage.push(Buffer.alloc(0), Buffer.from([0xff]), Buffer.from([0xe2, 0x98]));
    const wrong: string[] = [];
    let read = 0;
    for (let at = 0; at <= bytes.length; at++) {
      const cut = [bytes.subarray(0, at)];
      for (const piece of damage) {
        for (const removed of [0, 1, 2])
          cut.push(Buffer.concat([bytes.subarray(0, at), piece, bytes.subarray(at + removed)]));
      }
      for (const body of cut) {
        const expected = parsedWhole(body);
        let records: unknown[] | undefined;
        try {
          records = decodeOcpiList<unknown>(body);
        } catch (error) {
          if (!(error instanceof OcpiDecodeError)) throw error;
        }
        if (records !== undefined) read++;
        if (JSON.stringify(records) !== JSON.stringify(expected)) wrong.push(body.toString("utf8"));
      }
    }
    expect(wrong).toEqual([]);
    expect(read).toBeGreaterThan(100);
  });

  test("a body nested or left open past any real depth is read or refused, not a crash", () => {
    const deep = "[".repeat(100_000);
    expect(() => decodeOcpiList(Buffer.from(deep))).toThrow(OcpiDecodeError);
    expect(() => decodeOcpiList(Buffer.from(`{"data":${deep}`))).toThrow(OcpiDecodeError);
    expect(decodeOcpiList(Buffer.from(`[${deep}${"]".repeat(100_000)}]`))).toHaveLength(1);
  });

  test("records are read one at a time, and a failure status before the first", () => {
    const cut = ocpiListEntries<unknown>(Buffer.from("[1,2,oops]"));
    expect([cut.next().value, cut.next().value]).toMatchObject([{ value: 1 }, { value: 2 }]);
    expect(() => cut.next()).toThrow(/not JSON/);
    const failed = ocpiListEntries(Buffer.from('{"data":[1],"status_code":2001}'));
    expect(() => failed.next()).toThrow(/2001/);
  });
});

describe("normaliseLocation", () => {
  test("string coordinates become numbers and numeric ids become strings", () => {
    const location = normaliseLocation({
      country_code: "LT",
      party_id: "IGN",
      id: 440,
      publish: true,
      coordinates: { latitude: "56.0562790", longitude: "24.4085320" },
      evses: [
        {
          uid: 69058,
          status: "AVAILABLE",
          connectors: [{ id: 706999, standard: "IEC_62196_T2", tariff_ids: [4, "x"] }],
        },
      ],
    });
    expect(location.coordinates).toEqual({ latitude: 56.056279, longitude: 24.408532 });
    expect(location.id).toBe("440");
    expect(location.evses[0]).toMatchObject({ uid: "69058", status: "AVAILABLE" });
    expect(location.evses[0]?.connectors[0]).toMatchObject({
      id: "706999",
      tariff_ids: ["4", "x"],
    });
  });

  test("a location without usable coordinates is rejected", () => {
    expect(() =>
      normaliseLocation({ id: "1", coordinates: { latitude: "x", longitude: 1 } }),
    ).toThrow(/coordinates/);
    expect(() => normaliseLocation({ coordinates: { latitude: 1, longitude: 1 } })).toThrow(/id/);
  });

  test("a connector id shared by two EVSEs stays on each EVSE", () => {
    const location = normaliseLocation({
      id: "L",
      coordinates: { latitude: 1, longitude: 2 },
      evses: [
        { uid: "a", status: "AVAILABLE", connectors: [{ id: "1", standard: "IEC_62196_T2" }] },
        { uid: "b", status: "CHARGING", connectors: [{ id: "1", standard: "IEC_62196_T2" }] },
      ],
    });
    expect(location.evses.map((e) => [e.uid, e.status, e.connectors[0]?.id])).toEqual([
      ["a", "AVAILABLE", "1"],
      ["b", "CHARGING", "1"],
    ]);
  });

  test("NDW: a publish:false location is kept with publish false", () => {
    const [hidden, ...rest] = (json("ndw-locations.json") as unknown[]).map((l) =>
      normaliseLocation(l),
    );
    expect(hidden).toMatchObject({ id: "TEU_04554", party_id: "EVT", publish: false });
    expect(hidden?.evses[0]?.status).toBe("CHARGING");
    expect(rest.every((l) => l.publish === true)).toBe(true);
  });

  test("NDW: nulls are absent and a connector without power keeps its voltage and amperage", () => {
    const locations = (json("ndw-locations.json") as unknown[]).map((l) => normaliseLocation(l));
    const dc = locations.find((l) => l.id === "12084")?.evses[0]?.connectors[0];
    expect(dc).toBeDefined();
    expect("max_electric_power" in (dc as object)).toBe(false);
    expect(dc).toMatchObject({ power_type: "DC", max_voltage: 500, max_amperage: 120 });
    expect(connectorPowerKw(dc as never)).toBe(60);
  });

  test("Lithuania 2.3.0: naive local times and voltage/amperage names are read as sent", () => {
    const [vilnius, pasvalys] = decodeOcpiList<unknown>(fixture("lt-locations.json")).map((l) =>
      normaliseLocation(l),
    );
    expect(vilnius?.last_updated).toBe("2026-10-06T00:01:09");
    expect(vilnius?.time_zone).toBe("Europe/Vilnius");
    expect(vilnius?.country).toBe("LTU");
    expect(vilnius?.evses.map((e) => e.uid)).toEqual(["535", "12032"]);
    expect(vilnius?.evses[0]?.last_updated).toBe("2026-10-06T00:01:09");
    expect(pasvalys?.evses[0]?.connectors[0]).toMatchObject({
      id: "706999",
      max_voltage: 400,
      max_amperage: 18,
      max_electric_power: 22000,
      power_type: "AC_1_PHASE",
      tariff_ids: ["4"],
    });
  });

  test("publish and tax_included of 2.3.0 are read", () => {
    const location = normaliseLocation({
      id: "1",
      publish: false,
      coordinates: { latitude: 1, longitude: 2 },
    });
    expect(location.publish).toBe(false);
    expect(
      normaliseTariff({ id: "t", currency: "EUR", tax_included: "yes", elements: [] }).tax_included,
    ).toBe("YES");
  });

  test("opening times keep the weekday as a number and the hours as written", () => {
    const location = normaliseLocation({
      id: "1",
      coordinates: { latitude: 1, longitude: 2 },
      opening_times: {
        twentyfourseven: false,
        regular_hours: [{ weekday: 1, period_begin: "08:00", period_end: "18:00" }],
        exceptional_closings: [
          { period_begin: "2026-12-24T00:00:00Z", period_end: "2026-12-26T00:00:00Z" },
        ],
      },
    });
    expect(location.opening_times).toEqual({
      twentyfourseven: false,
      regular_hours: [{ weekday: 1, period_begin: "08:00", period_end: "18:00" }],
      exceptional_closings: [
        { period_begin: "2026-12-24T00:00:00Z", period_end: "2026-12-26T00:00:00Z" },
      ],
    });
  });
});

describe("connector power", () => {
  const connector = (c: Record<string, unknown>) =>
    normaliseLocation({
      id: "1",
      coordinates: { latitude: 1, longitude: 2 },
      evses: [{ uid: "e", connectors: [{ id: "1", standard: "X", ...c }] }],
    }).evses[0]!.connectors[0]!;
  const power = (c: Record<string, unknown>) => connectorPowerKw(connector(c));

  test("three-phase fallback accepts the adapter's casing and preserves published power", () => {
    const c = connector({ power_type: "ac_3_phase", max_voltage: 230, max_amperage: 16 });
    expect(c.power_type).toBe("ac_3_phase");
    expect(connectorPowerKw(c)).toBe(11.04);
    expect(connectorPowerKw({ ...c, max_electric_power: 7000 })).toBe(7);
  });

  test("overflowing watt strings and kW conversions are absent before computing fallback power", () => {
    for (const value of ["9".repeat(310), `${"9".repeat(308)} kW`]) {
      const c = connector({ max_electric_power: value, max_voltage: 230, max_amperage: 16 });
      expect(c).not.toHaveProperty("max_electric_power");
      expect(connectorPowerKw(c)).toBe(3.68);
    }
  });

  test("the calculator omits nonfinite supplied and derived power", () => {
    expect(connectorPowerKw({ id: "1", max_electric_power: Infinity })).toBeUndefined();
    expect(power({ max_voltage: Number.MAX_VALUE, max_amperage: 2 })).toBeUndefined();
  });

  test("watts become kilowatts", () => {
    expect(power({ max_electric_power: 22000 })).toBe(22);
  });

  test("units in strings are honoured", () => {
    expect(power({ max_electric_power: "11000 W" })).toBe(11);
    expect(power({ max_electric_power: "22 kW" })).toBe(22);
    expect(power({ max_electric_power: "22000" })).toBe(22);
  });

  test.each([
    [" \t22,5\u00a0KW\r\n", 22.5],
    ["\uFEFF11000\tW\u2028", 11],
    ["22000\n", 22],
    ["22\nkw", 22],
    ["22 k w", undefined],
    ["22 kW extra", undefined],
    ["-22 kW", undefined],
    [".5 kW", undefined],
    ["22. kW", undefined],
    ["22,5.0 kW", undefined],
    ["0 kW", undefined],
  ])("power grammar preserves %j", (value, expected) => {
    expect(power({ max_electric_power: value })).toBe(expected);
  });

  test("malformed power whitespace completes within a bounded subprocess", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=96",
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
          import assert from "node:assert/strict";
          const { normaliseLocation } = await import(process.argv[1]);
          const location = normaliseLocation({
            id: "bounded", coordinates: { latitude: 1, longitude: 2 },
            evses: [{ uid: "e", connectors: [{
              id: "c", max_electric_power: "1" + " ".repeat(100_000) + "!",
            }] }],
          });
          assert.equal(location.evses[0].connectors[0].max_electric_power, undefined);
          console.log("decoded");
        `,
        new URL("../decode.ts", import.meta.url).href,
      ],
      { encoding: "utf8", timeout: 2000, maxBuffer: 4096 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("decoded");
  });

  test("a missing power is voltage times amperage times phases", () => {
    expect(power({ power_type: "AC_3_PHASE", max_voltage: 230, max_amperage: 32 })).toBe(22.08);
    expect(power({ power_type: "AC_1_PHASE", max_voltage: 230, max_amperage: 16 })).toBe(3.68);
    expect(power({ power_type: "DC", max_voltage: 500, max_amperage: 120 })).toBe(60);
  });

  test("power is absent when it cannot be known", () => {
    expect(power({ power_type: "DC", max_voltage: 500 })).toBeUndefined();
    expect(power({ max_electric_power: "n/a" })).toBeUndefined();
    expect(power({ max_electric_power: 0 })).toBeUndefined();
  });
});

describe("normaliseTariff", () => {
  const tariffs = (name: string): OcpiTariff[] =>
    (json(name) as unknown[]).map((t) => normaliseTariff(t));

  test("NDW: a dated and a day-of-week restriction keep both", () => {
    const all = tariffs("ndw-tariffs.json");
    const dated = all.find((t) => t.id === "A0");
    expect(dated?.elements[0]?.restrictions).toEqual({ start_date: "2025-11-19" });
    const weekly = all.find((t) => t.party_id === "TNM");
    expect(weekly?.elements[0]?.restrictions).toMatchObject({
      start_time: "00:00",
      end_time: "23:59",
      day_of_week: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"],
    });
    expect(weekly?.tariff_alt_text).toEqual([{ language: "en", text: "0.392EURperKWH" }]);
  });

  test("a currency that is no ISO 4217 code refuses the tariff; a lower-case code is read", () => {
    expect(() => normaliseTariff({ id: "t", currency: "valueOf", elements: [] })).toThrow(
      /ISO 4217/,
    );
    expect(() => normaliseTariff({ id: "t", currency: "€", elements: [] })).toThrow(/ISO 4217/);
    expect(normaliseTariff({ id: "t", currency: "eur", elements: [] }).currency).toBe("EUR");
  });

  test("NDW: a tariff id shared by two parties stays distinguishable", () => {
    const shared = tariffs("ndw-tariffs.json").filter((t) => t.id === "238");
    expect(shared.map((t) => `${t.country_code}/${t.party_id}`)).toEqual(["NL/CKE", "NL/QWC"]);
  });

  test("VAT is the inline number, unknown VAT is absent and zero stays zero", () => {
    const tariff = normaliseTariff({
      id: "t",
      currency: "EUR",
      elements: [
        {
          price_components: [
            { type: "ENERGY", price: 0.47, vat: 21, step_size: 1 },
            { type: "TIME", price: 0.1, vat: null, step_size: 60 },
            { type: "FLAT", price: 0, vat: 0, step_size: 1 },
          ],
        },
      ],
    });
    expect(tariff.elements[0]?.price_components).toEqual([
      { type: "ENERGY", price: 0.47, vat: 21, step_size: 1 },
      { type: "TIME", price: 0.1, step_size: 60 },
      { type: "FLAT", price: 0, vat: 0, step_size: 1 },
    ]);
  });

  test("Lithuania 2.3.0: string prices, second-resolution times and tax_included are read", () => {
    const all = (json("lt-tariffs.json") as { data: unknown[] }).data.map((t) =>
      normaliseTariff(t),
    );
    const cheap = all.find((t) => t.id === "24");
    expect(cheap).toMatchObject({
      tax_included: "NO",
      min_price: { excl_vat: 0.1 },
      last_updated: "2026-09-11 12:26:21",
    });
    expect(cheap?.elements[0]?.price_components[0]).toEqual({
      type: "ENERGY",
      price: 0.21,
      vat: 21,
      step_size: 1,
    });
    const parking = all.find((t) => t.id === "26");
    expect(parking?.elements[1]?.restrictions).toEqual({ max_duration: 420 });
    expect(all.find((t) => t.id === "t_7c68523e2a9b42c4883e0275ab4fa805")?.tariff_alt_text).toEqual(
      [
        { language: "en", text: "0.38 Eur/kWh" },
        { language: "ru", text: "0.38 Eur/kWh" },
        { language: "lt", text: "0.38 Eur/kWh" },
      ],
    );
    expect(all.find((t) => t.id === "4")?.tax_included).toBeUndefined();
  });

  test("times with seconds are trimmed to the minute", () => {
    const tariff = normaliseTariff({
      id: "t",
      currency: "EUR",
      elements: [
        {
          price_components: [{ type: "ENERGY", price: "0.5", step_size: 1 }],
          restrictions: { start_time: "07:00:00", end_time: "19:30:00" },
        },
      ],
    });
    expect(tariff.elements[0]?.restrictions).toEqual({ start_time: "07:00", end_time: "19:30" });
  });

  test("zero upper bounds mean unset", () => {
    const tariff = normaliseTariff({
      id: "t",
      currency: "EUR",
      elements: [
        {
          price_components: [{ type: "TIME", price: 1, step_size: 1 }],
          restrictions: { min_duration: 1800, max_duration: 0, max_kwh: 0, min_kwh: 5 },
        },
      ],
    });
    expect(tariff.elements[0]?.restrictions).toEqual({ min_duration: 1800, min_kwh: 5 });
  });

  test("a restriction that is set but cannot be read is named, never left out", () => {
    const read = (restrictions: unknown) =>
      normaliseTariff({
        id: "t",
        currency: "EUR",
        elements: [{ price_components: [{ type: "ENERGY", price: 1 }], restrictions }],
      }).elements[0]?.restrictions;
    expect(
      read({
        start_time: null,
        max_power: "fast",
        min_kwh: 5,
        day_of_week: "SATURDAY",
        reservation: 1,
        start_date: {},
        min_soc: 80,
      }),
    ).toEqual({
      min_kwh: 5,
      reservation: "1",
      unreadable: ["start_date", "max_power", "day_of_week", "min_soc"],
    });
    expect(read({ day_of_week: ["SATURDAY", null] })).toEqual({
      day_of_week: ["SATURDAY"],
      unreadable: ["day_of_week"],
    });
    expect(read("weekends")).toEqual({ unreadable: ["restrictions"] });
    expect(
      read({ min_vehicle_soc: 80, max_vehicle_soc: 95, min_congestion_threshold: "full" }),
    ).toEqual({
      min_vehicle_soc: 80,
      max_vehicle_soc: 95,
      unreadable: ["min_congestion_threshold"],
    });
    expect(read(null)).toBeUndefined();
    expect(read({ max_kwh: -5 })).toEqual({ max_kwh: -5 });
  });

  test("a price object keeps both its amounts", () => {
    const tariff = normaliseTariff({
      id: "t",
      currency: "EUR",
      min_price: { excl_vat: 1, incl_vat: 1.19 },
      max_price: { excl_vat: "10.00" },
      elements: [],
    });
    expect(tariff.min_price).toEqual({ excl_vat: 1, incl_vat: 1.19 });
    expect(tariff.max_price).toEqual({ excl_vat: 10 });
  });

  test("a tariff without an id or currency is rejected", () => {
    expect(() => normaliseTariff({ currency: "EUR", elements: [] })).toThrow(/id/);
    expect(() => normaliseTariff({ id: "t", elements: [] })).toThrow(/currency/);
  });
});

describe("normaliseEmi3", () => {
  test("DE*MUC*E*CO1 and DEMUCECO1 are equal", () => {
    expect(normaliseEmi3("DE*MUC*E*CO1")).toBe("DEMUCECO1");
    expect(normaliseEmi3("DEMUCECO1")).toBe("DEMUCECO1");
    expect(normaliseEmi3(" de*muc *e*co1 ")).toBe("DEMUCECO1");
  });
});
