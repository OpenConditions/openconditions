import {
  __resetSkips,
  drainSkipped,
  type ParseOutput,
  type RecordDraft,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { type ChargingCatalogFeed, chargingMappingSchema } from "../feed-schema.js";
import { parseLayout } from "../formats/layout.js";
import {
  fixture,
  flandersFeed,
  hongKongFeed,
  nswFeed,
  parseContext,
  victoriaFeed,
  walloniaFeed,
} from "./helpers/charging-feed.js";
import { sealFailures } from "./helpers/seal.js";

const FETCHED = "2026-10-06T02:15:00Z";

beforeEach(() => __resetSkips());

function parse(feed: ChargingCatalogFeed, file: string): ParseOutput {
  const out = parseLayout(feed, { main: [fixture(file)] }, parseContext(FETCHED, 86400));
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  // A register publishes no live state.
  expect(out.observations).toEqual([]);
  expect(out.offers).toEqual([]);
  return out;
}

const site = (out: ParseOutput, stationId: string) => {
  const found = out.features.find((f) => String(f["id"]).endsWith(`-charging:${stationId}`));
  if (found === undefined) throw new Error(`no site ${stationId}`);
  return found;
};

type Component = {
  key: string;
  parentKey?: string;
  kind: string;
  details: Record<string, unknown>;
};
const components = (draft: RecordDraft) => (draft["components"] ?? []) as Component[];

/** A site's charge points: key, quantity and their connectors' details without the envelope. */
function evses(draft: RecordDraft) {
  const all = components(draft);
  return all
    .filter((c) => c.kind === "evse")
    .map((evse) => ({
      key: evse.key,
      ...(evse.details["quantity"] === undefined ? {} : { quantity: evse.details["quantity"] }),
      connectors: all
        .filter((c) => c.parentKey === evse.key)
        .map(
          ({ key, details: { kind: _kind, v: _v, ...rest } }): Record<string, unknown> => ({
            key,
            ...rest,
          }),
        ),
    }));
}

describe("geojson", () => {
  const HEIST = "51.056186,4.702364,50five";

  test("Flanders: one operator's rows at one position become one site with an EVSE per row", () => {
    const out = parse(flandersFeed(), "be-vlg-mow.json");
    expect(out.features).toHaveLength(5);
    expect(drainSkipped(flandersFeed().id)).toEqual({});
    const heist = site(out, HEIST);
    expect(heist).toMatchObject({
      kind: "charging_site",
      lifecycle: "operational",
      operator: { role: "operator", name: [{ lang: "nl", text: "50five" }] },
      // Public: open to every driver round the clock.
      access: { audience: "public" },
      openingHours: { osm: "24/7", twentyFourSeven: true },
      externalIds: [{ scheme: "provider", id: HEIST, authority: "be-vlg-mow-charging" }],
      location: {
        geometry: { type: "Point", coordinates: [4.702364, 51.05618604] },
        address: {
          street: "Schaliehoevestraat 12",
          postalCode: "2220",
          city: "Heist-op-den-Berg",
          region: "ANTWERPEN",
          country: "BE",
        },
      },
    });
    const ac = {
      standard: "IEC_62196_T2",
      powerType: "AC_3_PHASE",
      current: "ac",
      maxPowerKw: 22,
    };
    expect(evses(heist)).toEqual([
      { key: "NLLMSE1000065444*1", connectors: [{ key: "NLLMSE1000065444*1/1", ...ac }] },
      { key: "NLLMSE1000065444*2", connectors: [{ key: "NLLMSE1000065444*2/1", ...ac }] },
    ]);
    const dc = {
      standard: "IEC_62196_T2_COMBO",
      powerType: "DC",
      current: "dc",
      maxPowerKw: 75,
    };
    expect(evses(site(out, "50.875493,4.488353,50five"))).toEqual([
      { key: "NLLMSE1234739685*1", connectors: [{ key: "NLLMSE1234739685*1/1", ...dc }] },
      { key: "NLLMSE1234739685*2", connectors: [{ key: "NLLMSE1234739685*2/1", ...dc }] },
    ]);
    // Semi-public: open to every driver, for at least ten hours a day.
    const semiPublic = site(out, "50.913749,4.398263,50five");
    expect(semiPublic).toMatchObject({ access: { audience: "public" } });
    expect(semiPublic).not.toHaveProperty("openingHours");
  });

  test("Flanders: a row without an id is still a charge point of its site", () => {
    const out = parse(flandersFeed(), "be-vlg-mow.json");
    expect(evses(site(out, "51.299029,4.778831,Alfen")).map((e) => e.key)).toEqual(["row-1"]);
  });

  test("Flanders: one EVSE id published at two places stays two sites", () => {
    const doc = JSON.parse(fixture("be-vlg-mow.json").toString("utf8")) as {
      features: { properties: Record<string, unknown> }[];
    };
    const id = doc.features[0]!.properties["uniek_identificatienummer"];
    doc.features[2]!.properties["uniek_identificatienummer"] = id;
    const out = parseLayout(
      flandersFeed(),
      { main: [Buffer.from(JSON.stringify(doc))] },
      parseContext(FETCHED),
    );
    expect(out.features).toHaveLength(5);
    expect(evses(site(out, HEIST)).map((e) => e.key)).toContain(id);
    expect(evses(site(out, "50.913749,4.398263,50five")).map((e) => e.key)).toEqual([id]);
  });

  test("Flanders: a second plug after a semicolon does not hide the first", () => {
    const doc = JSON.parse(fixture("be-vlg-mow.json").toString("utf8")) as {
      features: { properties: Record<string, unknown> }[];
    };
    const dc = doc.features.filter((f) => f.properties["stroomtype"] === "dc");
    for (const f of dc) f.properties["connector"] = "IEC_62196_T2_COMBO; TESLA_S";
    const out = parseLayout(
      flandersFeed(),
      { main: [Buffer.from(JSON.stringify({ ...doc, features: dc }))] },
      parseContext(FETCHED),
    );
    expect(evses(out.features[0]!)[0]!.connectors[0]).toMatchObject({
      standard: "IEC_62196_T2_COMBO",
    });
    expect(drainSkipped(flandersFeed().id)).toEqual({});
  });

  test("Flanders: a location split across pages is still one site", () => {
    const doc = JSON.parse(fixture("be-vlg-mow.json").toString("utf8")) as { features: unknown[] };
    const page = (features: unknown[]) => Buffer.from(JSON.stringify({ ...doc, features }));
    const out = parseLayout(
      flandersFeed(),
      { main: [page(doc.features.slice(0, 1)), page(doc.features.slice(1))] },
      parseContext(FETCHED),
    );
    expect(out.features).toHaveLength(5);
    expect(evses(site(out, HEIST))).toHaveLength(2);
  });

  test("Hong Kong: count columns become EVSEs with quantity by standard", () => {
    const out = parse(hongKongFeed(), "hk-epd.geojson");
    expect(out.features).toHaveLength(3);
    const yuen = site(out, "Yuen Chau Kok Complex");
    expect(yuen).toMatchObject({
      name: [
        { lang: "en", text: "Yuen Chau Kok Complex" },
        { lang: "zh-Hant", text: "圓州角綜合大樓" },
        { lang: "zh-Hans", text: "圆州角综合大楼" },
      ],
      location: { address: { text: "35 Ngan Shing Street, Sha Tin", country: "HK" } },
    });
    expect(evses(yuen)).toEqual([
      {
        key: "MEDIUM_IEC62196_no",
        quantity: 10,
        connectors: [{ key: "MEDIUM_IEC62196_no/1", standard: "IEC_62196_T2", current: "ac" }],
      },
      {
        key: "STANDARD_BS1363_no",
        connectors: [
          { key: "STANDARD_BS1363_no/1", standard: "DOMESTIC_G", format: "socket", current: "ac" },
        ],
      },
    ]);
    const elements = evses(site(out, "ELEMENTS Carpark"));
    expect(elements.map((e) => [e.key, e.quantity, e.connectors[0]?.["standard"]])).toEqual([
      ["FAST_CCS_DC_COMBO_no", 6, "IEC_62196_T2_COMBO"],
      ["MEDIUM_IEC62196_no", 9, "IEC_62196_T2"],
      ["QUICK_CCS_DC_COMBO_no", 21, "IEC_62196_T2_COMBO"],
      ["QUICK_CHAdeMO_no", 3, "CHADEMO"],
      ["QUICK_GB_T20234_3_DC__no", 6, "GBT_DC"],
      ["QUICK_IEC62196_no", 67, "IEC_62196_T2"],
    ]);
    // The tiers are ranges, so no connector claims a power.
    expect(
      out.features.flatMap(components).some((c) => c.details["maxPowerKw"] !== undefined),
    ).toBe(false);
  });

  test("Victoria: '1 x CCS2, 1 x CHAdeMO' on one charger gives one EVSE with two connectors; 'CCS2' alone gives one", () => {
    const out = parse(victoriaFeed(), "au-vic.geojson");
    // The record with every property null has no id.
    expect(out.features).toHaveLength(5);
    expect(drainSkipped(victoriaFeed().id)).toEqual({ malformed: 1 });
    const tatura = site(out, "104 Hogan Street, TATURA VIC 3614");
    expect(tatura).toMatchObject({
      name: [{ lang: "en", text: "Tatura" }],
      operator: { name: [{ lang: "en", text: "Tatura Carwash" }] },
    });
    // `chargers` "1 x 25kW Charger": one charge point with both plugs.
    const dc25 = { current: "dc", maxPowerKw: 25 };
    expect(evses(tatura)).toEqual([
      {
        key: "1",
        connectors: [
          { key: "1/1", standard: "IEC_62196_T2_COMBO", ...dc25 },
          { key: "1/2", standard: "CHADEMO", ...dc25 },
        ],
      },
    ]);
    // "2 x 60kW" with the plug "CCS2": two identical charge points.
    expect(evses(site(out, "30 Howitt Avenue, Eastwood, VIC 3875"))).toEqual([
      {
        key: "1",
        quantity: 2,
        connectors: [{ key: "1/1", standard: "IEC_62196_T2_COMBO", current: "dc", maxPowerKw: 60 }],
      },
    ]);
    const cranbourne =
      "Melbourne City Football Club - 369 Casey Fields Blvd, Cranbourne East VIC 3977";
    expect(evses(site(out, cranbourne))).toEqual([
      {
        key: "1",
        quantity: 2,
        connectors: [{ key: "1/1", standard: "IEC_62196_T2", current: "ac", maxPowerKw: 22 }],
      },
    ]);
    const kerang = evses(site(out, "Albert St (Car Park), KERANG VIC 3579"));
    expect(kerang).toHaveLength(1);
    expect(kerang[0]?.connectors.map((c) => [c["standard"], c["maxPowerKw"]])).toEqual([
      ["CHADEMO", 50],
      ["IEC_62196_T2_COMBO", 50],
    ]);
    // An empty plug list keeps the published charger with a plug it does not name.
    expect(evses(site(out, "1 McMillan St, Anglesea VIC 3230"))).toEqual([
      { key: "1", connectors: [{ key: "1/1", standard: "UNKNOWN", maxPowerKw: 50 }] },
    ]);
  });

  test("Victoria: a site to be completed after the fetch is planned", () => {
    const out = parse(victoriaFeed(), "au-vic.geojson");
    // " November 2026" lies after the fetch (2026-10-06), " July 2025" before it.
    expect(site(out, "30 Howitt Avenue, Eastwood, VIC 3875")["lifecycle"]).toBe("planned");
    expect(site(out, "1 McMillan St, Anglesea VIC 3230")["lifecycle"]).toBe("operational");
    expect(site(out, "104 Hogan Street, TATURA VIC 3614")["lifecycle"]).toBe("operational");
    const doc = JSON.parse(fixture("au-vic.geojson").toString("utf8")) as {
      features: { properties: Record<string, unknown> }[];
    };
    const completing = (when: string) => {
      const [tatura] = doc.features;
      const feature = {
        ...tatura,
        properties: { ...tatura!.properties, estimated_project_completion: when },
      };
      const parsed = parseLayout(
        victoriaFeed(),
        { main: [Buffer.from(JSON.stringify({ ...doc, features: [feature] }))] },
        parseContext(FETCHED),
      );
      return parsed.features[0]?.["lifecycle"];
    };
    expect(completing("31/10/2026")).toBe("planned");
    expect(completing("05/10/2026")).toBe("operational");
    expect(completing("6 October 2026")).toBe("operational");
    expect(completing("7 October 2026")).toBe("planned");
    expect(completing("October 2026")).toBe("planned");
    expect(completing("September 2026")).toBe("operational");
    expect(completing("soon")).toBe("operational");
  });

  test("Victoria: plugs without chargers are one charge point; neither is a site without components", () => {
    const doc = JSON.parse(fixture("au-vic.geojson").toString("utf8")) as {
      features: { properties: Record<string, unknown> }[];
    };
    const [tatura, anglesea] = doc.features;
    const features = [
      { ...tatura, properties: { ...tatura!.properties, chargers: null } },
      { ...anglesea, properties: { ...anglesea!.properties, chargers: "" } },
    ];
    const out = parseLayout(
      victoriaFeed(),
      { main: [Buffer.from(JSON.stringify({ ...doc, features }))] },
      parseContext(FETCHED),
    );
    expect(sealFailures(out.features)).toEqual([]);
    expect(evses(site(out, "104 Hogan Street, TATURA VIC 3614"))).toEqual([
      {
        key: "1",
        connectors: [
          { key: "1/1", standard: "IEC_62196_T2_COMBO", current: "dc" },
          { key: "1/2", standard: "CHADEMO", current: "dc" },
        ],
      },
    ]);
    expect(site(out, "1 McMillan St, Anglesea VIC 3230")).not.toHaveProperty("components");
  });
});

describe("csv", () => {
  test("Wallonia: an EPSG:31370 WKT point lands in Namur", () => {
    const out = parse(walloniaFeed(), "be-wal-spw.csv");
    // The row without an EMPLACEMENT_ID is skipped.
    expect(out.features).toHaveLength(4);
    expect(drainSkipped(walloniaFeed().id)).toEqual({ malformed: 1 });
    const namur = site(out, "89b3a26e-f841-11ee-b689-42010aa400b8");
    const [lon, lat] = (namur["location"] as { geometry: { coordinates: [number, number] } })
      .geometry.coordinates;
    expect(Math.abs(lon - 4.858691)).toBeLessThan(1e-5);
    expect(Math.abs(lat - 50.469649)).toBeLessThan(1e-5);
    expect(namur).toMatchObject({
      operator: { name: [{ lang: "fr", text: "50 five" }] },
      access: { audience: "restricted" },
      location: {
        address: {
          street: "Boulevard de Merckem 60",
          postalCode: "5000",
          city: "Namur",
          country: "BE",
        },
      },
      details: { parkingType: "on_street" },
    });
    // No plug standard is published, so none is claimed.
    expect(evses(namur)).toEqual([
      { key: "67409491", connectors: [{ key: "67409491/1", standard: "UNKNOWN", maxPowerKw: 22 }] },
      { key: "67409492", connectors: [{ key: "67409492/1", standard: "UNKNOWN", maxPowerKw: 22 }] },
    ]);
    const tournai = site(out, "f9ac76b8-4f3c-11e8-a7df-42010a840002");
    expect(tournai).not.toHaveProperty("operator");
    expect(tournai).toMatchObject({
      access: { audience: "public" },
      details: { parkingType: "parking_garage" },
    });
  });

  test("Wallonia: the province, and a location's restrictions on each of its charge points", () => {
    const lines = fixture("be-wal-spw.csv").toString("utf8").split("\n");
    const header = lines[0]!.replace(/^﻿/, "").split(";");
    const at = (name: string) => header.indexOf(name);
    const namur = lines.find((l) => l.includes('"67409491"'))!.split(";");
    namur[at("RESTRICTIONS_EMPLACEMENT")] = '"[""ONLY_CUSTOMERS"",""TIME_RESTRICTED""]"';
    const odd = [...namur];
    odd[at("CONNECTEUR_ID")] = '"99"';
    odd[at("EMPLACEMENT_ID")] = '"odd"';
    odd[at("RESTRICTIONS_EMPLACEMENT")] = '"[""ONLY_TAXIS""]"';
    const out = parseLayout(
      walloniaFeed(),
      { main: [Buffer.from([lines[0], namur.join(";"), odd.join(";")].join("\n"))] },
      parseContext(FETCHED, 86400),
    );
    expect(drainSkipped(walloniaFeed().id)).toEqual({ unknown_value: 1 });
    const draft = site(out, "89b3a26e-f841-11ee-b689-42010aa400b8");
    expect(draft).toMatchObject({ location: { address: { region: "Namur" } } });
    const evse = (draft["components"] as { key: string; details: Record<string, unknown> }[]).find(
      (c) => c.key === "67409491",
    );
    expect(evse?.details["parkingRestrictions"]).toEqual(["customers"]);
  });

  test("NSW: 'Upcoming' is a planned site; '2x350kW & 2x175kW' gives two EVSE groups of 350 and 175 kW", () => {
    const out = parse(nswFeed(), "au-nsw.csv");
    // A working charger's type is its current, an upcoming one's no current: neither is unread.
    expect(drainSkipped(nswFeed().id)).toEqual({});
    expect(out.features).toHaveLength(7);
    const ourimbah = site(out, "-33.353198,151.369027,NRMA Electric");
    expect(ourimbah).toMatchObject({
      lifecycle: "planned",
      operator: { name: [{ lang: "en", text: "NRMA Electric" }] },
      location: {
        geometry: { coordinates: [151.369027, -33.353198] },
        address: { text: "129 Pacific Hwy Ourimbah NSW 2258 Australia", country: "AU" },
      },
    });
    expect(ourimbah).not.toHaveProperty("name");
    expect(evses(ourimbah)).toEqual([
      { key: "1", quantity: 2, connectors: [{ key: "1/1", standard: "UNKNOWN", maxPowerKw: 350 }] },
      { key: "2", quantity: 2, connectors: [{ key: "2/1", standard: "UNKNOWN", maxPowerKw: 175 }] },
    ]);
    // A plug count is not a count of charge points: a single rating is one.
    expect(site(out, "-31.557629,143.386007,NRMA")).toMatchObject({ lifecycle: "operational" });
    expect(evses(site(out, "-31.557629,143.386007,NRMA"))).toEqual([
      {
        key: "1",
        connectors: [{ key: "1/1", standard: "UNKNOWN", current: "dc", maxPowerKw: 50 }],
      },
    ]);
    // Three operators at one point are three sites.
    const figtree = out.features.filter((f) => String(f["id"]).includes(":-34.436615,150.863298,"));
    expect(figtree).toHaveLength(3);
    const grove = site(out, "-34.436615,150.863298,Non-networked");
    expect(grove).not.toHaveProperty("operator");
    expect(grove).toMatchObject({ name: [{ lang: "en", text: "Figtree Grove Shopping Centre" }] });
    // An `AC` rating names no power.
    expect(evses(grove)).toEqual([
      { key: "1", connectors: [{ key: "1/1", standard: "UNKNOWN", current: "ac" }] },
    ]);
    // A bare number is kW.
    const dulwich = evses(site(out, "-33.909859,151.141688,EVE Australia"));
    expect(dulwich[0]?.connectors[0]).toMatchObject({ maxPowerKw: 22 });
  });

  test("NSW: one operator's rows a few metres apart are one site", () => {
    const lines = fixture("au-nsw.csv").toString("utf8").split("\n");
    // The Wilcannia charger listed again 4 m north, as a row per charger.
    const again = lines[2]!.replace("-31.557629", "-31.557593").replace(/^16,/, "17,");
    const out = parse(nswFeed(), "au-nsw.csv");
    const both = parseLayout(
      nswFeed(),
      { main: [Buffer.from([...lines.slice(0, 3), again, ...lines.slice(3)].join("\n"))] },
      parseContext(FETCHED, 86400),
    );
    expect(both.features).toHaveLength(out.features.length);
    const wilcannia = both.features.filter((f) => String(f["id"]).includes(",143.386007,NRMA"));
    expect(wilcannia.map((f) => f["id"])).toEqual([
      "oc:feature:au-nsw-tfnsw-charging:-31.557593,143.386007,NRMA",
    ]);
    expect(evses(wilcannia[0]!).map((e) => e.key)).toEqual(["1", "-31.557629,143.386007,NRMA:1"]);
  });
});

describe("edge records", () => {
  test("a row without its EVSE key never takes the key of another charge point", () => {
    const header =
      "OBJECTID;CONNECTEUR_ID;EMPLACEMENT_ID;OPERATEUR;ADRESSE;CODE_POSTAL;VILLE;PROVINCE;TYPE_ACCES;TYPE_EMPLACEMENT;RESTRICTIONS_EMPLACEMENT;PUISSANCE_KW;TYPE_RECHARGE;DISTANCE_SORTIE_METRE;DISTANCE_AUTOROUTE_METRE;DATETRANS;WKT_GEOM\n";
    const row = (connector: string, kw: string) =>
      `"1";"${connector}";"loc";"Op";"Rue 1";"5000";"Namur";"Namur";"public";"ON_STREET";"";"${kw}";"Normal";"1";"1";"2026-04-10T00:00:00";"POINT (184781.2 128873.1)"\n`;
    const csv = header + row("", "11") + row("1", "22");
    const out = parseLayout(walloniaFeed(), { main: [Buffer.from(csv)] }, parseContext(FETCHED));
    expect(sealFailures(out.features)).toEqual([]);
    expect(evses(site(out, "loc")).map((e) => [e.key, e.connectors[0]?.["maxPowerKw"]])).toEqual([
      ["1", 22],
      ["row-1", 11],
    ]);
  });

  test("a value a map does not name counts as unknown", () => {
    const feed: ChargingCatalogFeed = {
      ...nswFeed(),
      format: "json",
      layout: { lon: "lon", lat: "lat" },
      charging: {
        id: "id",
        audience: { field: "access", map: { public: "public" } },
        connectors: {
          row: {
            standard: { field: "plug", map: { CCS: "IEC_62196_T2_COMBO" } },
            current: { field: "cur", map: { DC: "dc" } },
          },
        },
      },
    };
    const rows = [
      { id: "a", lon: 151.2, lat: -33.9, access: "members", plug: "CCS", cur: "DC" },
      { id: "a", lon: 151.2, lat: -33.9, plug: "XYZ", cur: "DC" },
    ];
    const out = parseLayout(
      feed,
      { main: [Buffer.from(JSON.stringify(rows))] },
      parseContext(FETCHED),
    );
    expect(evses(site(out, "a")).map((e) => e.connectors[0]?.["standard"])).toEqual([
      "IEC_62196_T2_COMBO",
      "UNKNOWN",
    ]);
    expect(drainSkipped(feed.id)).toEqual({ unknown_value: 2 });
  });

  test("names in several languages keep each non-empty one in its language, in mapping order", () => {
    const feed: ChargingCatalogFeed = {
      ...nswFeed(),
      format: "json",
      layout: { lon: "lon", lat: "lat" },
      charging: {
        id: "id",
        names: [
          { field: "fr", lang: "fr" },
          { field: "nl", lang: "nl" },
          { field: "de", lang: "de" },
        ],
        connectors: { row: {} },
      },
    };
    const rows = [
      { id: "a", lon: 4.35, lat: 50.85, fr: "Gare du Midi", nl: "Zuidstation", de: " " },
      { id: "b", lon: 4.36, lat: 50.86 },
    ];
    const out = parseLayout(
      feed,
      { main: [Buffer.from(JSON.stringify(rows))] },
      parseContext(FETCHED),
    );
    expect(sealFailures(out.features)).toEqual([]);
    expect(site(out, "a")["name"]).toEqual([
      { lang: "fr", text: "Gare du Midi" },
      { lang: "nl", text: "Zuidstation" },
    ]);
    expect(site(out, "b")["name"]).toBeUndefined();
  });

  test("a mapping sets name or names, not both", () => {
    const both = {
      id: "id",
      name: ["n"],
      names: [{ field: "n", lang: "en" }],
      connectors: { row: {} },
    };
    expect(chargingMappingSchema.safeParse(both).success).toBe(false);
    expect(chargingMappingSchema.safeParse({ ...both, name: undefined }).success).toBe(true);
  });

  test("a record without a position is skipped as having no geometry", () => {
    const feed = nswFeed();
    const csv =
      "OBJECTID,Station_name,Station_address,Operator,Number_of_plugs,Charger_Type,Charger_rating,Latitude,Longitude,LGANAME,PCODE,Source\n" +
      "1,,Somewhere,NRMA,2,AC,22 kW,,,,,\n";
    const out = parseLayout(feed, { main: [Buffer.from(csv)] }, parseContext(FETCHED));
    expect(out.features).toEqual([]);
    expect(drainSkipped(feed.id)).toEqual({ no_geometry: 1 });
  });
});
