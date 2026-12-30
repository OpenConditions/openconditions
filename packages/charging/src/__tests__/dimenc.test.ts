import {
  __resetSkips,
  drainSkipped,
  type EgressRecord,
  isPublicRecord,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture } from "./helpers/charging-feed.js";
import { chargingParser } from "./helpers/charging-parser.js";
import { connectorsOf, evsesOf, siteFor } from "./helpers/components.js";

const FEED = "nc-dimenc-charging";
const parseRegister = chargingParser("dimenc", FEED, "2026-12-30T16:32:00Z", 86400);
const site = siteFor(FEED);

interface Collection {
  features: { geometry: unknown; properties: Record<string, unknown> }[];
}
const read = (name: string) => JSON.parse(fixture(name).toString("utf8")) as Collection;
const register = () => ({
  stations: read("nc-dimenc-stations.json"),
  points: read("nc-dimenc-points.json"),
});
const parse = ({ stations, points } = register()) =>
  parseRegister({
    main: [Buffer.from(JSON.stringify(stations))],
    points: [Buffer.from(JSON.stringify(points))],
  });
const keys = (draft: Parameters<typeof evsesOf>[0]) => evsesOf(draft).map((e) => e.key);

describe("New Caledonia's charging register", () => {
  beforeEach(() => __resetSkips());

  test("a station takes its charge points, each with its own id, plugs and power", () => {
    const out = parse();
    const slk = site(out, "NC-98800-2022-5-S");
    expect(slk).toMatchObject({
      name: [{ lang: "fr", text: "Orphelina" }],
      operator: { name: [{ text: "SLK" }] },
      access: { audience: "public" },
      lifecycle: "unknown",
      location: {
        geometry: { coordinates: [166.443841811722, -22.2829161468197] },
        address: {
          street: "4 Rue Jules Michelet Orphelina",
          postalCode: "98800",
          city: "NOUMEA",
          country: "NC",
        },
      },
    });
    expect(keys(slk)).toEqual([1, 2, 3].map((n) => `NC-98800-2022-5-S-PC${n}`));
    const plugs = connectorsOf(slk, "NC-98800-2022-5-S-PC1").map((c) => c.details);
    expect(plugs).toHaveLength(3);
    expect(plugs).toMatchObject([
      { standard: "IEC_62196_T2_COMBO", current: "dc", maxPowerKw: 20 },
      { standard: "DOMESTIC_E", current: "ac" },
      { standard: "IEC_62196_T2", current: "ac", maxPowerKw: 20 },
    ]);
    // The point's power is no domestic socket's.
    expect(plugs[1]).not.toHaveProperty("maxPowerKw");
    expect(out.observations).toEqual([]);
    expect(out.offers).toEqual([]);
    expect(drainSkipped(FEED)).toEqual({});
  });

  test("a plug the form does not name is unknown, a CHAdeMO one is DC", () => {
    const out = parse();
    const ferry = site(out, "NC-98800-2023-33-S");
    expect(connectorsOf(ferry, "NC-98800-2023-33-S-PC3")[0]?.details).toMatchObject({
      standard: "UNKNOWN",
      maxPowerKw: 22,
    });
    const [plug] = connectorsOf(site(out, "NC-98880-2025-47-S"), "NC-98880-2025-47-S-PC1");
    expect(plug?.details).toMatchObject({ standard: "CHADEMO", current: "dc", maxPowerKw: 30 });
  });

  test("three posts one operator declared at one place are one site, under the oldest id", () => {
    const out = parse();
    expect(keys(site(out, "NC-98800-2026-57-S"))).toEqual(
      [57, 58, 59].map((n) => `NC-98800-2026-${n}-S-PC1`),
    );
    expect(site(out, "NC-98800-2026-58-S")).toBeUndefined();
    expect(out.features).toHaveLength(7);
  });

  test("a site is open round the clock only when every charge point says so without a remark", () => {
    const hours = (of: Record<string, unknown>) => {
      const all = register();
      for (const { properties } of all.points.features) {
        if (String(properties["ID_PC"]).startsWith("NC-98800-2023-33-S")) {
          Object.assign(properties, { INFO_OUVERTURE: null }, of);
        }
      }
      const draft = site(parse(all), "NC-98800-2023-33-S");
      const details = draft?.["details"] as { openingHoursText?: { text: string }[] } | undefined;
      return [draft?.["openingHours"], details?.openingHoursText?.[0]?.text];
    };
    expect(hours({ AMPLITUDE_OUVERTURE: "24/24,7/7jours" })).toMatchObject([
      { twentyFourSeven: true, timezone: "Pacific/Noumea" },
      undefined,
    ]);
    const INFO_OUVERTURE = "Selon accessibilité du parking";
    expect(hours({ AMPLITUDE_OUVERTURE: "24/24,7/7jours", INFO_OUVERTURE })).toEqual([
      undefined,
      INFO_OUVERTURE,
    ]);
    // Every hour, but of which days?
    expect(hours({ AMPLITUDE_OUVERTURE: "24/24" })).toEqual([undefined, "24/24"]);
    expect(hours({ AMPLITUDE_OUVERTURE: "horaires" })).toEqual([undefined, undefined]);
  });

  test("the rows' order and new object ids change nothing", () => {
    const all = register();
    all.stations.features.reverse();
    all.points.features.reverse();
    const sorted = (out: ReturnType<typeof parse>) =>
      [...out.features].sort((a, b) => String(a["id"]).localeCompare(String(b["id"])));
    expect(sorted(parse(all))).toEqual(sorted(parse()));
  });

  test("a Type 2 plug does not take a power above what it can give", () => {
    const power = (kw: number) => {
      const all = register();
      for (const { properties } of all.points.features) {
        if (String(properties["ID_PC"]).startsWith("NC-98800-2022-5-S")) {
          properties["PUISSANCE_MAX_kW"] = kw;
        }
      }
      return connectorsOf(site(parse(all), "NC-98800-2022-5-S"), "NC-98800-2022-5-S-PC1").map(
        (c) => (c.details as { maxPowerKw?: number }).maxPowerKw,
      );
    };
    // Combo2, E, T2.
    expect(power(44)).toEqual([44, undefined, undefined]);
    expect(power(43.7)).toEqual([43.7, undefined, 43.7]);
  });

  /** The register with the charge points of Parking Cook / Ferry under another station id. */
  const renumbered = (...stationIds: string[]) => {
    const all = register();
    let n = 0;
    for (const { properties } of all.points.features) {
      const id = String(properties["ID_PC"]);
      if (!id.startsWith("NC-98800-2023-33-S")) continue;
      const to = stationIds[n++ % stationIds.length] ?? "";
      properties["ID_PC"] = id.replace("NC-98800-2023-33-S", to);
    }
    return all;
  };

  test("charge points that kept a station's former postal code stay with it", () => {
    // As NC-98835-2025-46-S, whose charge point is NC-98800-2025-46-S-PC1.
    const ferry = site(parse(renumbered("NC-98835-2023-33-S")), "NC-98800-2023-33-S");
    expect(keys(ferry)).toEqual([1, 2, 3, 4].map((n) => `NC-98835-2023-33-S-PC${n}`));
    expect(drainSkipped(FEED)).toEqual({});
  });

  test("charge points two postal codes claim for one number stay unmatched", () => {
    const all = renumbered("NC-98835-2023-33-S", "NC-98809-2023-33-S");
    const [group, ...rest] = evsesOf(site(parse(all), "NC-98800-2023-33-S"));
    expect(rest).toEqual([]);
    expect(group?.details).toMatchObject({ quantity: 4 });
    expect(drainSkipped(FEED)).toEqual({ malformed: 4 });
  });

  test("a station whose charge points carry another number keeps the count it declares", () => {
    const all = renumbered("NC-98800-2023-99-S");
    const [group, ...rest] = evsesOf(site(parse(all), "NC-98800-2023-33-S"));
    expect(rest).toEqual([]);
    expect(group?.details).toMatchObject({ quantity: 4 });
    expect(drainSkipped(FEED)).toEqual({ malformed: 4 });
  });

  test("a repeated row and one without an id are malformed", () => {
    const all = register();
    const [station] = all.stations.features;
    const [point] = all.points.features;
    all.stations.features.push(station!, {
      geometry: null,
      properties: { ...station!.properties, ID_STATION: null },
    });
    all.points.features.push(point!);
    expect(parse(all).features).toHaveLength(7);
    expect(drainSkipped(FEED)).toEqual({ malformed: 3 });
  });

  test("an error page, or a register without charge points, is no empty register", () => {
    const { stations } = register();
    const main = [Buffer.from(JSON.stringify(stations))];
    const error = [Buffer.from('{"error":{"code":500,"message":"Error performing query"}}')];
    const empty = [Buffer.from('{"type":"FeatureCollection","features":[]}')];
    expect(() => parseRegister({ main: error, points: error })).toThrow(/not a feature collection/);
    expect(() => parseRegister({ main, points: error })).toThrow(/not a feature collection/);
    expect(() => parseRegister({ main, points: empty })).toThrow(/no charge point/);
    for (const id of [null, "PC1"]) {
      const all = register();
      for (const { properties } of all.points.features) properties["ID_PC"] = id;
      expect(() => parse(all)).toThrow(/no charge point/);
    }
  });

  test("the feed credits the DIMENC under a licence that allows republication", () => {
    const feed = catalogFeed(FEED);
    expect(feed.license).toBe("etalab-2.0");
    expect(feed.attribution).toMatch(/DIMENC/);
    const { features } = parse();
    expect(features[0]?.["provenance"]).toMatchObject({
      attribution: { provider: feed.attribution, license: "etalab-2.0" },
    });
    expect(features.every((f) => isPublicRecord(f as unknown as EgressRecord))).toBe(true);
  });
});
