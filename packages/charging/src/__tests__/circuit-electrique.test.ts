import { __resetSkips, drainSkipped } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { fixture } from "./helpers/charging-feed.js";
import { chargingParser } from "./helpers/charging-parser.js";
import { components, connectorsOf, evsesOf, siteFor } from "./helpers/components.js";

const FEED = "ca-circuitelectrique-charging";
const parseList = chargingParser("circuit-electrique", FEED, "2026-12-30T14:36:00Z", 21600);
const list = fixture("ca-circuit-electrique.csv").toString("utf8");
const parse = (csv = list) => parseList({ main: [Buffer.from(csv)] });
const site = siteFor(FEED);
const [header = "", ...rows] = list.trimEnd().split("\n");
const csv = (...lines: string[]) => [header, ...lines].join("\n");
const keys = (draft: Parameters<typeof evsesOf>[0]) => evsesOf(draft).map((e) => e.key);

/** A row of one charge point, its other columns those of a Montréal kerbside one. */
const row = (over: Record<string, string>) => {
  const names = header.split(",").map((n) => n.replaceAll('"', ""));
  const base = (rows[0] ?? "").split(",").map((v) => v.replaceAll('"', ""));
  return names.map((n, i) => `"${over[n] ?? base[i]}"`).join(",");
};

describe("Circuit électrique's station list", () => {
  beforeEach(() => __resetSkips());

  test("the charge points of one name and postal code are one site, with their number, current, power and price", () => {
    const out = parse();
    const curb = site(out, "10001 | BSR | ANJ | 7070 Jean-Talon, H1M3T4");
    expect(curb).toMatchObject({
      name: [{ lang: "fr", text: "10001 | BSR | ANJ | 7070 Jean-Talon" }],
      operator: { name: [{ text: "Circuit électrique" }] },
      location: {
        geometry: { coordinates: [-73.56931, 45.597136] },
        address: {
          houseNumber: "7070",
          street: "rue Jean-Talon Est",
          postalCode: "H1M 3T4",
          city: "Montréal",
          region: "QC",
          country: "CA",
        },
      },
      details: { parkingType: "on_street" },
    });
    expect(keys(curb)).toEqual(["CEA-11314", "CEA-11452"]);
    expect(evsesOf(curb)[0]).toMatchObject({ physicalReference: "CEA-11314" });
    const [plug] = connectorsOf(curb, "CEA-11314");
    // The list names no plug.
    expect(plug?.details).toMatchObject({ standard: "UNKNOWN", current: "ac", maxPowerKw: 6.2 });
    expect(out.observations).toEqual([]);
    expect(drainSkipped(FEED)).toEqual({});
  });

  test("one name in two towns is two sites; one site's two positions stay one", () => {
    const out = parse();
    expect(keys(site(out, "Bibliothèque municipale, J0Z1X0"))).toEqual(["CEA-13107", "CEA-13114"]);
    expect(keys(site(out, "Bibliothèque municipale, J0T2B0"))).toEqual(["CEA-17528", "CEA-17529"]);
    const college = site(out, "Collège de Valleyfield, J6T1X6");
    expect(keys(college)).toEqual(["CEA-10076", "CEA-12371", "CEA-12375"]);
    expect(college?.["location"]).toMatchObject({
      geometry: { coordinates: [-74.1330042095206, 45.2532258183344] },
    });
    const moved = components(college).find((c) => c.key === "CEA-12371");
    expect(moved).toMatchObject({ position: { coordinates: [-74.133173, 45.252907] } });
  });

  test("fast and standard chargers listed under two names at one place are one site", () => {
    const out = parse();
    expect(keys(site(out, "BRCC - Dixville - Piscine municipale, J0B1P0"))).toEqual([
      "CECH-00281",
      "CEA-13160",
      "CEA-13167",
    ]);
    expect(site(out, "Municipalité de Dixville - Piscine municipale, J0B1P0")).toBeUndefined();
  });

  test("a merged charge point keeps its own entry's name, which may be a level of the car park", () => {
    const garage = site(
      parse(),
      "Ville de Sherbrooke - Stationnement Wellington Sud - SS2, J1H5E9",
    );
    const directions = (key: string) =>
      evsesOf(garage).find((e) => e.key === key)?.details["directions"];
    expect(evsesOf(garage)).toHaveLength(12);
    expect(directions("CEA-13203")).toBeUndefined();
    expect(directions("CEA-13234")).toEqual([
      { lang: "fr", text: "Ville de Sherbrooke - Stationnement Wellington Sud - SS3" },
    ]);
  });

  test("an hourly or session price is an offer with taxes, a tiered one only a text", () => {
    const out = parse();
    const offers = (name: string) =>
      out.offers.filter(
        (o) => (o["subject"] as { id: string }).id === `oc:feature:${FEED}:${name}`,
      );
    expect(offers("10001 | BSR | ANJ | 7070 Jean-Talon, H1M3T4")).toMatchObject([
      {
        currency: "CAD",
        priceIncludesVat: true,
        url: "https://www.lecircuitelectrique.com/tarifs",
        elements: [{ components: [{ type: "time", unit: "h", price: { amount: "1.1" } }] }],
      },
    ]);
    expect(offers("Collège de Valleyfield, J6T1X6")).toMatchObject([
      { elements: [{ components: [{ type: "flat", price: { amount: "2.5" } }] }] },
    ]);
    const manic = "BRCC - Manic 5 - Centrale, G5T2T2";
    // Its one offer is the level 2 charger's.
    expect(offers(manic)).toHaveLength(1);
    expect(connectorsOf(site(out, manic), "CEA-10077")[0]?.details["tariffRefs"]).toEqual([
      offers(manic)[0]?.["id"],
    ]);
    const fast = connectorsOf(site(out, manic), "CEK-00665")[0]?.details;
    expect(fast).toMatchObject({ current: "dc", maxPowerKw: 100 });
    expect(fast).not.toHaveProperty("tariffRefs");
    expect(site(out, manic)?.["details"]).toMatchObject({
      tariffText: [
        {
          lang: "fr",
          text: "Recharge rapide, par palier (à partir de) : 0,38 $ ; 0,49 $ ; 18,83 $",
        },
      ],
    });
  });

  test("the order of the rows changes nothing", () => {
    const { features, offers } = parse(csv(...[...rows].reverse()));
    const expected = parse();
    const sorted = (records: Record<string, unknown>[]) =>
      [...records].sort((a, b) => String(a["id"]).localeCompare(String(b["id"])));
    expect(sorted(features)).toEqual(sorted(expected.features));
    expect(sorted(offers)).toEqual(sorted(expected.offers));
  });

  test("a free session costs nothing; an unknown pricing, level or price is left out and counted", () => {
    const point = "Nom de la borne de recharge";
    const out = parse(
      csv(
        row({ [point]: "A", Coût: "0", "Mode de tarification": "par session" }),
        row({ [point]: "B", "Mode de tarification": "par kWh" }),
        row({ [point]: "C", Coût: "gratuit" }),
        row({ [point]: "D", "Niveau de recharge": "Niveau 9" }),
        row({ [point]: "E", Coût: "" }),
      ),
    );
    const [only] = out.features;
    const priced = keys(only).filter(
      (k) => "tariffRefs" in (connectorsOf(only, k)[0]?.details ?? {}),
    );
    expect(keys(only)).toEqual(["A", "B", "C", "D", "E"]);
    expect(priced).toEqual(["A", "D"]);
    expect(out.offers.map((o) => o["elements"])).toMatchObject([
      [{ components: [{ type: "flat", price: { amount: "0" } }] }],
      [{ components: [{ type: "time", price: { amount: "1.1" } }] }],
    ]);
    expect(drainSkipped(FEED)).toEqual({ unknown_value: 3 });
  });

  test("a row without a number, a site name or a place, or listed twice, is counted", () => {
    const point = "Nom de la borne de recharge";
    const out = parse(
      csv(
        row({ [point]: "A" }),
        row({ [point]: "A" }),
        row({ [point]: "" }),
        row({ [point]: "B", "Nom du parc": "" }),
        row({ [point]: "C", Latitude: "" }),
      ),
    );
    expect(out.features.map(keys)).toEqual([["A"]]);
    expect(drainSkipped(FEED)).toEqual({ malformed: 3, no_geometry: 1 });
  });

  test("a street keeps an ordinal that is no house number", () => {
    const [numbered, ordinal] = parse(
      csv(
        row({ "Nom du parc": "X", Rue: "8200, Boulevard de Rome", Latitude: "46" }),
        row({ "Nom du parc": "Y", Rue: "7e Rue", Latitude: "47" }),
      ),
    ).features.map((f) => (f["location"] as { address: Record<string, string> }).address);
    expect(numbered).toMatchObject({ houseNumber: "8200", street: "Boulevard de Rome" });
    expect(ordinal).toMatchObject({ street: "7e Rue" });
    expect(ordinal).not.toHaveProperty("houseNumber");
  });

  test("a body that is not the list fails the parse", () => {
    expect(() => parse("<html>Service indisponible</html>")).toThrow(/not the station list/);
    expect(() => parse(list.replace("Coût", "Prix"))).toThrow(/not the station list/);
  });
});
