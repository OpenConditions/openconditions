import {
  drainSkipped,
  type EgressRecord,
  isPublicRecord,
  type ParseOutput,
} from "@openconditions/ingest-framework";
import { describe, expect, test } from "vitest";
import { parseParkApiV3 } from "../formats/parkapi-v3.js";
import { fixture, mobidataFeed, parseContext } from "./helpers/parking-feed.js";
import { readingsByProperty } from "./helpers/parking-output.js";
import { sealFailures } from "./helpers/seal.js";

const FETCHED = "2026-10-05T03:31:40Z";

function parse(main: Buffer, sources?: Buffer): ParseOutput {
  const out = parseParkApiV3(
    mobidataFeed(),
    { main: [main], ...(sources ? { sources: [sources] } : {}) },
    parseContext(FETCHED),
  );
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const both = () => parse(fixture("parkapi-v3-sites.json"), fixture("parkapi-v3-sources.json"));

const site = (out: ParseOutput, stationId: string) =>
  out.features.find((f) => f["id"] === `oc:feature:de-bw-mobidata-parking:${stationId}`);

const readings = readingsByProperty(site);

/** The fixture with its items replaced, for cases the capture holds no site of. */
function sitesWith(edit: (items: Record<string, unknown>[]) => Record<string, unknown>[]) {
  const doc = JSON.parse(fixture("parkapi-v3-sites.json").toString("utf8"));
  return Buffer.from(JSON.stringify({ ...doc, items: edit(doc.items) }));
}

describe("parkapi-v3", () => {
  /** The capture's lorry park as one of Esslingen's, which names no licence of its own. */
  const lorryPark = (item: Record<string, unknown>) => ({ ...item, source_id: 61 });

  test("ParkAPI v3: a site for lorries is truck parking with live counts", () => {
    const out = parse(
      sitesWith((items) => [lorryPark(items[0]!)]),
      fixture("parkapi-v3-sources.json"),
    );
    const aachen = site(out, "50294");
    expect(aachen).toMatchObject({
      type: "truck_parking",
      name: [{ lang: "de", text: "Aachener Land Süd" }],
      externalIds: [
        { scheme: "provider", id: "50294", authority: "de-bw-mobidata-parking/esslingen" },
      ],
      components: [
        {
          key: "truck:any",
          details: {
            kind: "parking_area",
            v: 1,
            vehicleType: "truck",
            userGroup: "any",
            capacity: 90,
          },
        },
      ],
      details: { capacityTotal: 90, usage: ["truck"], layout: "surface" },
      access: { audience: "unknown", payment: ["free"] },
    });
    expect(readings(out, "50294")).toEqual({
      "parking.available": 0,
      "parking.status": "open",
    });
    const reading = out.observations.find(
      (o) => (o["subject"] as { featureId: string }).featureId === aachen?.["id"],
    );
    expect(reading?.["phenomenonTime"]).toEqual({ instant: "2026-10-05T03:28:48Z" });
  });

  test("ParkAPI v3: a Karlsruhe site credits Stadt Karlsruhe under CC-BY-4.0 as upstream", () => {
    const out = both();
    const karstadt = site(out, "19776");
    expect(karstadt).toMatchObject({
      type: "off_street",
      externalIds: [
        { scheme: "provider", id: "19776", authority: "de-bw-mobidata-parking/karlsruhe" },
      ],
      location: { address: { text: "Zähringerstraße 69, 76133 Karlsruhe", country: "DE" } },
      provenance: {
        sourceId: "de-bw-mobidata-parking",
        sourceFormat: "parkapi-v3",
        attribution: { license: "DL-DE-BY-2.0" },
        upstream: [{ publisher: "Stadt Karlsruhe", recordId: "66", license: "CC-BY-4.0" }],
      },
      details: { heightLimit: { value: 2, unit: "m" }, layout: "multi_storey" },
    });
    expect(readings(out, "19780")).toMatchObject({
      "parking.status": "closed",
    });
  });

  test("ParkAPI v3: of the sources MobiData BW lists, Toll Collect alone is left out", () => {
    const sources = JSON.parse(fixture("parkapi-v3-sources.json").toString("utf8")).items as {
      id: number;
      uid: string;
    }[];
    expect(sources).toHaveLength(71);
    const id = mobidataFeed().id;
    drainSkipped(id);
    const out = parse(
      sitesWith((items) =>
        sources.map((source) => ({ ...items[3], ...source, source_id: source.id })),
      ),
      fixture("parkapi-v3-sources.json"),
    );
    const kept = new Set(out.features.map((f) => f["id"]));
    expect(
      sources.filter((s) => !kept.has(`oc:feature:${id}:${s.id}`)).map(({ uid }) => uid),
    ).toEqual(["toll_collect"]);
    expect(drainSkipped(id)).toEqual({ unlicensed: 1 });
    expect(out.unlicensed?.sources).toEqual([
      {
        source: "Toll Collect: Truck Parking",
        license: "Nutzungsbedingungen der Toll Collect GmbH",
      },
    ]);
    // Its captured lorry park, and the live count with it.
    expect(site(both(), "50294")).toBeUndefined();
    expect(JSON.stringify(both().observations)).not.toContain("50294");
  });

  test("ParkAPI v3: a site that names no source of the list is left out, as one not in it", () => {
    const { id } = mobidataFeed();
    const unlisted: Record<string, unknown>[] = [
      { source_id: undefined, source_uid: undefined },
      { source_id: null },
      { source_id: "12" },
      { source_id: 4_711 },
      { source_id: undefined, source_uid: "gone" },
    ];
    for (const named of unlisted) {
      drainSkipped(id);
      const out = parse(
        sitesWith((items) => [{ ...items[3], id: 1, ...named }, items[3]!]),
        fixture("parkapi-v3-sources.json"),
      );
      expect(site(out, "1"), JSON.stringify(named)).toBeUndefined();
      expect(out.features, JSON.stringify(named)).toHaveLength(1);
      expect(drainSkipped(id)).toEqual({ unlicensed: 1 });
      expect(out.unlicensed?.sources).toMatchObject([{ license: "not in the source list" }]);
      // What is stored of it stays until a later list may name it.
      expect(out.publication?.stated?.unlicensed).toEqual([`oc:feature:${id}:1`]);
    }
  });

  test("ParkAPI v3: a source listed without the field for its licence has one nobody knows", () => {
    const { id } = mobidataFeed();
    const doc = JSON.parse(fixture("parkapi-v3-sources.json").toString("utf8"));
    const karlsruhe = doc.items.find((s: { uid: string }) => s.uid === "karlsruhe");
    const given = (attribution_license: unknown) => {
      Object.assign(karlsruhe, { attribution_license, attribution_url: null });
      drainSkipped(id);
      const out = parse(fixture("parkapi-v3-sites.json"), Buffer.from(JSON.stringify(doc)));
      drainSkipped(id);
      return out;
    };
    // Naming none is an answer: the bundle's licence holds.
    for (const none of [null, ""]) expect(site(given(none), "19780")).toBeDefined();
    for (const unread of [undefined, { id: "cc-by/4.0" }]) {
      const out = given(unread);
      expect(site(out, "19780")).toBeUndefined();
      expect(out.publication?.stated?.unlicensed).toContain(`oc:feature:${id}:19780`);
      expect(out.unlicensed?.sources).toContainEqual({ source: "Stadt Karlsruhe: PKW-Parkplätze" });
    }
  });

  test.each(["CC BY 4.0", "ODbL-1.0"])(
    "captures %s upstream on every live reading and enforces public admission",
    (license) => {
      const doc = JSON.parse(fixture("parkapi-v3-sources.json").toString("utf8"));
      for (const source of doc.items)
        if (source.uid === "karlsruhe")
          Object.assign(source, { attribution_license: license, attribution_url: null });
      const out = parse(fixture("parkapi-v3-sites.json"), Buffer.from(JSON.stringify(doc)));
      const feature = site(out, "19780")!;
      const selected = out.observations.filter(
        (o) => (o["subject"] as { featureId: string }).featureId === feature["id"],
      );
      expect(selected.length).toBeGreaterThan(0);
      for (const reading of selected) {
        expect((reading["provenance"] as Record<string, unknown>)["upstream"]).toEqual(
          (feature["provenance"] as Record<string, unknown>)["upstream"],
        );
        expect(isPublicRecord(reading as unknown as EgressRecord)).toBe(license !== "ODbL-1.0");
      }
    },
  );

  test("ParkAPI v3: a source under a licence that does not let its sites pass on gives none", () => {
    drainSkipped(mobidataFeed().id);
    const doc = JSON.parse(fixture("parkapi-v3-sources.json").toString("utf8"));
    const karlsruhe = doc.items.find((s: { uid: string }) => s.uid === "karlsruhe");
    const given = (attribution_license: string, attribution_url: string | null) => {
      Object.assign(karlsruhe, { attribution_license, attribution_url });
      return parse(fixture("parkapi-v3-sites.json"), Buffer.from(JSON.stringify(doc)));
    };
    const out = given("CC BY-NC 4.0", "https://creativecommons.org/licenses/by-nc/4.0/");
    expect(site(out, "19780")).toBeUndefined();
    // Its other sources name none, and are under the licence of the bundle.
    expect(out.features.length).toBeGreaterThan(0);
    expect(JSON.stringify(out.observations)).not.toContain("19780");
    // Once for each of the source's two sites, beside Toll Collect's.
    expect(drainSkipped(mobidataFeed().id)).toEqual({ unlicensed: 3 });
    // The licence is known to withhold them: what is stored of them ends now.
    expect(out.publication?.stated?.unlicensed).toEqual([
      "oc:feature:de-bw-mobidata-parking:50294",
    ]);
    // Words nobody knows beside the page of a licence that does.
    const paged = given("Offene Daten", "https://creativecommons.org/licenses/by/4.0/deed.de");
    expect(site(paged, "19780")?.["provenance"]).toMatchObject({
      upstream: [{ license: "CC-BY-4.0" }],
    });
    // Words nobody knows, and no page that settles them: what is stored stays a while.
    const unread = given("Offene Daten", "https://example.org/offene-daten");
    expect(site(unread, "19780")).toBeUndefined();
    expect(unread.publication).toEqual({
      featuresComplete: true,
      offersComplete: true,
      statesComplete: true,
      stated: {
        idPrefixes: ["oc:feature:de-bw-mobidata-parking:"],
        unlicensed: [50294, 19776, 19780].map((id) => `oc:feature:de-bw-mobidata-parking:${id}`),
        graceSec: 14 * 86_400,
      },
    });
    expect(unread.unlicensed?.sources).toEqual([
      { source: "Stadt Karlsruhe: PKW-Parkplätze", license: "Offene Daten" },
      {
        source: "Toll Collect: Truck Parking",
        license: "Nutzungsbedingungen der Toll Collect GmbH",
      },
    ]);
  });

  test("ParkAPI v3: a publisher name too long for a licensing record leaves it out, not the poll", () => {
    drainSkipped(mobidataFeed().id);
    const doc = JSON.parse(fixture("parkapi-v3-sources.json").toString("utf8"));
    for (const source of doc.items) {
      if (source.uid !== "karlsruhe") continue;
      source.attribution_contributor = "x".repeat(1001);
      source.attribution_url = "https://example.org/licence";
    }
    const out = parse(fixture("parkapi-v3-sites.json"), Buffer.from(JSON.stringify(doc)));
    const provenance = site(out, "19780")?.["provenance"] as { upstream: object[] } | undefined;
    expect(provenance?.upstream[0]).not.toHaveProperty("licensing");
    expect(drainSkipped(mobidataFeed().id)).toEqual({ unknown_value: 2, unlicensed: 1 });
  });

  test("ParkAPI v3: a source without a contributor is credited by its name and licence text", () => {
    const out = both();
    expect(site(out, "16590")?.["provenance"]).toMatchObject({
      upstream: [
        { publisher: "Verband Region Stuttgart", recordId: "1445", license: "DL-DE-BY-2.0" },
      ],
    });
    expect(site(out, "43273")?.["provenance"]).toMatchObject({
      upstream: [{ publisher: "Ladenburg: Parkraumcheck", recordId: "3" }],
    });
    expect(site(out, "43273")).toMatchObject({ type: "on_street" });
  });

  test("ParkAPI v3: a free count is bounded by the live capacity", () => {
    const out = both();
    // 143 free of 147 live spaces, though the static capacity says 137.
    expect(readings(out, "16590")).toEqual({ "parking.available": 143 });
    expect(site(out, "16590")).toMatchObject({
      type: "park_and_ride",
      details: { capacityTotal: 137 },
    });
  });

  test("ParkAPI v3: free capacity above capacity is no reading", () => {
    const out = parse(
      sitesWith((items) => [
        // Above the live capacity, which wins over the static one.
        { ...items[3], id: 1, capacity: 200, realtime_capacity: 140, realtime_free_capacity: 143 },
        // Without a live capacity, the static one bounds it.
        { ...items[3], id: 2, capacity: 137, realtime_capacity: undefined },
        { ...items[3], id: 3, capacity: 150, realtime_capacity: undefined },
      ]),
      fixture("parkapi-v3-sources.json"),
    );
    expect(readings(out, "1")).toEqual({});
    expect(readings(out, "2")).toEqual({});
    expect(readings(out, "3")).toEqual({ "parking.available": 143 });
  });

  test("ParkAPI v3: a site's restrictions are areas with their hours, stays and live counts", () => {
    const out = parse(
      sitesWith((items) => [
        {
          ...items[3],
          id: 1,
          restrictions: [
            { type: "DISABLED", capacity: 11, realtime_capacity: 10, realtime_free_capacity: 4 },
            { type: "WOMEN", capacity: 5, max_stay: "PT2H" },
            // A count of none is no area.
            { type: "CHARGING", capacity: 0 },
            { type: "TAXI", capacity: 2 },
            // Every audience at some hours: the area of the site's own vehicles.
            { max_stay: "PT2H", hours: "Mo-Fr 08:00-18:00" },
            { type: "TRUCK", capacity: 3, realtime_free_capacity: 1 },
            // Above its capacity: no reading for the area.
            { type: "FAMILY", capacity: 2, realtime_free_capacity: 3 },
          ],
        },
      ]),
      fixture("parkapi-v3-sources.json"),
    );
    const feature = site(out, "1")!;
    expect(feature).toMatchObject({ type: "park_and_ride", details: { capacityTotal: 137 } });
    expect((feature["details"] as { usage?: string[]; maxStay?: unknown }).usage).not.toContain(
      "truck",
    );
    // The stay at some hours only is the area's, not the site's.
    expect((feature["details"] as { maxStay?: unknown }).maxStay).toBeUndefined();
    const components = feature["components"] as { key: string; details: Record<string, unknown> }[];
    expect(components.map((c) => [c.key, c.details["capacity"]])).toEqual([
      ["car:disabled", 11],
      ["car:women", 5],
      ["car:taxi", 2],
      ["car:any", undefined],
      ["truck:any", 3],
      ["car:family", 2],
    ]);
    expect(components[1]!.details).toMatchObject({ maxStay: { value: 120, unit: "min" } });
    expect(components[3]!.details).toMatchObject({
      hours: { osm: "Mo-Fr 08:00-18:00" },
      maxStay: { value: 120, unit: "min" },
    });
    const byArea = Object.fromEntries(
      out.observations
        .filter((o) => o["property"] === "parking.available")
        .map((o) => [
          (o["subject"] as { componentKey?: string }).componentKey ?? "site",
          (o["result"] as { value: unknown }).value,
        ]),
    );
    expect(byArea).toEqual({ site: 143, "car:disabled": 4, "truck:any": 1 });
  });

  test("ParkAPI v3: a site restricted to lorries as a whole is a lorry park, whatever its source", () => {
    const out = parse(
      sitesWith((items) => [
        // A car site restricted to lorries, as Esslingen has one.
        { ...items[1], id: 1, capacity: 12, restrictions: [{ type: "TRUCK" }] },
        // A site without the restriction is no lorry park.
        { ...lorryPark(items[0]!), id: 2, restrictions: [] },
      ]),
      fixture("parkapi-v3-sources.json"),
    );
    expect(site(out, "1")).toMatchObject({
      type: "truck_parking",
      externalIds: [{ authority: "de-bw-mobidata-parking/karlsruhe" }],
      components: [{ key: "truck:any", details: { capacity: 12 } }],
      details: { usage: ["truck"] },
    });
    expect(site(out, "2")).toMatchObject({
      type: "off_street",
      externalIds: [{ authority: "de-bw-mobidata-parking/esslingen" }],
    });
    expect(site(out, "2")?.["components"]).toBeUndefined();
  });

  test("ParkAPI v3: without any list of sources nothing is published, for they have licences of their own", () => {
    const main = fixture("parkapi-v3-sites.json");
    expect(() => parse(main)).toThrow("without the list of their sources");
    const empty = Buffer.from(JSON.stringify({ items: [], total_count: 0 }));
    expect(() => parse(main, empty)).toThrow("without the list of their sources");
  });

  test("ParkAPI v3: a record of a source that is not in the list is left out until the list names it", () => {
    const feed = mobidataFeed();
    const { items } = JSON.parse(fixture("parkapi-v3-sources.json").toString("utf8")) as {
      items: { uid: string }[];
    };
    const listing = (sources: object[]) => {
      drainSkipped(feed.id);
      return parseParkApiV3(
        feed,
        {
          main: [
            sitesWith(([, karstadt, , kirchheim]) => [
              karstadt!,
              { ...kirchheim, source_uid: "vrs_kirchheim", source_id: undefined },
            ]),
          ],
          sources: [Buffer.from(JSON.stringify(sources))],
          spots: [spotsWith(([, mannheim]) => [{ ...mannheim, source_id: 12 }])],
        },
        parseContext(FETCHED),
      );
    };
    const out = listing(items.filter(({ uid }) => !["karlsruhe", "vrs_kirchheim"].includes(uid)));
    expect([...out.features, ...out.observations]).toEqual([]);
    expect(drainSkipped(feed.id)).toEqual({ unlicensed: 3 });
    const sites = ["spot/762", "19776", "16590"].map((id) => `oc:feature:${feed.id}:${id}`);
    expect(out.unlicensed).toEqual({
      sources: [
        { source: "source 12", license: "not in the source list" },
        { source: "vrs_kirchheim", license: "not in the source list" },
      ],
      sites,
    });
    // What is stored of them may stay: the next list may name them again.
    expect(out.publication?.stated?.unlicensed).toEqual(sites);
    expect(listing(items).features).toHaveLength(3);
    expect(drainSkipped(feed.id)).toEqual({});
  });

  test("ParkAPI v3: only car sites and sites without a purpose are kept", () => {
    drainSkipped(mobidataFeed().id);
    const out = parse(
      sitesWith((items) => [
        { ...items[1], id: 1, purpose: "BIKE", type: "STANDS" },
        { ...items[1], id: 2, purpose: undefined },
        { ...items[1], id: 3, lat: null },
      ]),
      fixture("parkapi-v3-sources.json"),
    );
    expect(out.features.map((f) => f["id"])).toEqual(["oc:feature:de-bw-mobidata-parking:2"]);
    // The bicycle site is left out by design; the unplaceable one is skipped.
    expect(drainSkipped(mobidataFeed().id)).toEqual({ no_geometry: 1 });
  });

  test("ParkAPI v3: a site off the globe has no geometry, and null entries name nothing", () => {
    drainSkipped(mobidataFeed().id);
    const sources = JSON.parse(fixture("parkapi-v3-sources.json").toString("utf8"));
    const out = parse(
      sitesWith((items) => [
        { ...items[1], id: 1, lat: 180.0000001 },
        { ...items[1], id: 2, external_identifiers: [null, { type: "DHID", value: "de:1" }] },
      ]),
      Buffer.from(JSON.stringify({ ...sources, items: [null, ...sources.items] })),
    );
    expect(out.features.map((f) => f["id"])).toEqual(["oc:feature:de-bw-mobidata-parking:2"]);
    expect(drainSkipped(mobidataFeed().id)).toEqual({ no_geometry: 1 });
  });

  test("ParkAPI v3: a live state at a time without a zone is no reading", () => {
    const out = parse(
      sitesWith((items) => [
        { ...items[1], id: 1, realtime_data_updated_at: "2026-03-29T02:30:00" },
      ]),
      fixture("parkapi-v3-sources.json"),
    );
    expect(readings(out, "1")).toEqual({});
  });

  const maxStay = (restrictions: unknown[], extra: Record<string, unknown> = {}) => {
    const out = parse(
      sitesWith((items) => [{ ...items[1], id: 1, restrictions, ...extra }]),
      fixture("parkapi-v3-sources.json"),
    );
    return (site(out, "1")?.["details"] as { maxStay?: unknown } | undefined)?.maxStay;
  };

  test("ParkAPI v3: a maximum stay for every audience at all hours is the site's", () => {
    expect(maxStay([{ max_stay: "PT2H" }])).toEqual({ value: 120, unit: "min" });
    expect(maxStay([{ max_stay: "P1DT30M" }])).toEqual({ value: 1470, unit: "min" });
    // Alternatives: any of them allows the longest.
    expect(maxStay([{ max_stay: "PT1H" }, { max_stay: "PT3H" }])).toEqual({
      value: 180,
      unit: "min",
    });
    // The deprecated site field, in seconds, when no restriction gives one.
    expect(maxStay([], { max_stay: 5400 })).toEqual({ value: 90, unit: "min" });
    expect(maxStay([{ max_stay: "PT4H" }], { max_stay: 5400 })).toEqual({
      value: 240,
      unit: "min",
    });
  });

  test("ParkAPI v3: a maximum stay for one audience, some hours or of no fixed length is not the site's", () => {
    expect(maxStay([{ type: "DISABLED", capacity: 3, max_stay: "PT2H" }])).toBeUndefined();
    expect(maxStay([{ max_stay: "PT2H", hours: "Mo-Fr 08:00-18:00" }])).toBeUndefined();
    expect(maxStay([{ capacity: 4, max_stay: "PT2H" }])).toBeUndefined();
    expect(maxStay([{ max_stay: "P1M" }])).toBeUndefined();
    expect(maxStay([{ max_stay: "PT" }])).toBeUndefined();
    expect(maxStay([{ max_stay: "2 hours" }])).toBeUndefined();
  });

  test("ParkAPI v3: supervision, lighting and a roof", () => {
    const out = parse(
      sitesWith((items) => [
        { ...items[1], id: 1, supervision_type: "ATTENDED", has_lighting: true },
        { ...items[1], id: 2, supervision_type: "VIDEO" },
        {
          ...items[1],
          id: 3,
          supervision_type: "NO",
          type: "OFF_STREET_PARKING_GROUND",
          is_covered: true,
        },
        // A garage is covered already.
        { ...items[1], id: 4, is_covered: true },
        // Supervised, without saying how.
        { ...items[1], id: 5, supervision_type: "YES" },
      ]),
      fixture("parkapi-v3-sources.json"),
    );
    expect(site(out, "1")?.["details"]).toMatchObject({
      supervision: "on_site",
      securityFeatures: ["lighting"],
    });
    expect(site(out, "2")?.["details"]).toMatchObject({ securityFeatures: ["cctv"] });
    expect(site(out, "2")?.["details"]).not.toHaveProperty("supervision");
    expect(site(out, "3")?.["details"]).toMatchObject({ supervision: "none", layout: "covered" });
    expect(site(out, "4")?.["details"]).toMatchObject({ layout: "multi_storey" });
    expect(site(out, "5")?.["details"]).toMatchObject({ supervision: "supervised" });
  });

  test("ParkAPI v3: a site restricted to customers as a whole is a customers' car park", () => {
    const out = parse(
      sitesWith((items) => [
        { ...items[1], id: 1, restrictions: [{ type: "CUSTOMER" }] },
        { ...items[1], id: 2, restrictions: [{ type: "CUSTOMER", capacity: 260 }] },
        // Part of a site: the customers' area, and the site stays everyone's.
        { ...items[1], id: 3, restrictions: [{ type: "CUSTOMER", capacity: 20 }] },
      ]),
      fixture("parkapi-v3-sources.json"),
    );
    for (const id of ["1", "2"]) {
      expect(site(out, id)).toMatchObject({
        access: { audience: "customers" },
        details: { usage: ["customer"] },
      });
    }
    expect(site(out, "3")).not.toHaveProperty("access");
    expect(site(out, "3")?.["components"]).toEqual([
      expect.objectContaining({
        key: "car:customers",
        details: expect.objectContaining({ capacity: 20 }),
      }),
    ]);
  });

  test("ParkAPI v3: a site's photo, limits, outline, bay layout, region and stops", () => {
    const line = {
      type: "LineString",
      coordinates: [
        [8.4, 49],
        [8.41, 49],
      ],
    };
    const out = parse(
      sitesWith((items) => [
        {
          ...items[4],
          id: 1,
          photo_url: "https://example.org/p.jpg",
          max_width: 230,
          capacity_min: 5,
          capacity_max: 9,
          orientation: "DIAGONAL",
          side: "LEFT",
          parking_type: "HALF_ON_KERB",
          linear_parking_position: "ROAD_CENTER_LINE",
          geojson: line,
          official_region_code: "082120000000",
          related_location: "Schule am Park",
          external_identifiers: [{ type: "DHID", value: "de:08212:1" }],
        },
        // An unclosed ring is no outline; an eight-digit municipality key is no regional key.
        {
          ...items[4],
          id: 2,
          geojson: {
            type: "Polygon",
            coordinates: [
              [
                [8.4, 49],
                [8.41, 49],
                [8.41, 49.01],
              ],
            ],
          },
          official_region_code: "08212000",
        },
      ]),
      fixture("parkapi-v3-sources.json"),
    );
    const feature = site(out, "1")!;
    expect(feature["images"]).toEqual([{ url: "https://example.org/p.jpg", category: "site" }]);
    expect(feature["location"]).toMatchObject({
      geometry: { type: "Point" },
      admin: { country: "DE", geocodes: [{ scheme: "ars", code: "082120000000" }] },
      areaDescription: [{ lang: "de", text: "Schule am Park" }],
    });
    expect(feature["details"]).toMatchObject({
      widthLimit: { value: 2.3, unit: "m" },
      capacityRange: { min: 5, max: 9 },
      bays: { orientation: "diagonal", side: "left", position: "half_on_kerb" },
      outline: { geometry: line, line: "road_centre" },
      stops: [{ scheme: "ifopt", id: "de:08212:1" }],
    });
    expect(site(out, "2")?.["details"]).not.toHaveProperty("outline");
    expect(site(out, "2")?.["location"]).not.toHaveProperty("admin.geocodes");
  });

  test("ParkAPI v3: a source's licence page goes with its credit", () => {
    const out = parse(
      sitesWith((items) => [
        { ...items[2], id: 1 },
        { ...items[4], id: 2 },
      ]),
      fixture("parkapi-v3-sources.json"),
    );
    const upstream = (id: string) =>
      (site(out, id)?.["provenance"] as { upstream: Record<string, unknown>[] } | undefined)
        ?.upstream[0];
    expect(upstream("1")).toMatchObject({
      publisher: "Stadt Karlsruhe",
      license: "CC-BY-4.0",
      licensing: {
        declarations: [{ text: "CC-BY-4.0", url: "http://creativecommons.org/licenses/by/4.0/" }],
        bindings: [
          {
            subject: "Stadt Karlsruhe",
            license: {
              kind: "spdx",
              expression: "CC-BY-4.0",
              url: "http://creativecommons.org/licenses/by/4.0/",
            },
          },
        ],
      },
    });
    // Without a licence page the publish step captures the licence alone, as before.
    expect(upstream("2")).not.toHaveProperty("licensing");
  });
  /** The spots capture, with its items edited. */
  function spotsWith(edit: (items: Record<string, unknown>[]) => Record<string, unknown>[]) {
    const doc = JSON.parse(fixture("parkapi-v3-spots.json").toString("utf8"));
    return Buffer.from(JSON.stringify({ ...doc, items: edit(doc.items) }));
  }

  const withSpots = (spots: Buffer) => {
    const out = parseParkApiV3(
      mobidataFeed(),
      {
        main: [fixture("parkapi-v3-sites.json")],
        sources: [fixture("parkapi-v3-sources.json")],
        spots: [spots],
      },
      parseContext(FETCHED),
    );
    expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
    return out;
  };

  test("attached bays credit their own source and original ID without relicensing other readings", () => {
    const sources = [
      { id: 12, uid: "city", name: "City", attribution_license: "CC BY 4.0" },
      { id: 55, name: "Bay operator", attribution_license: "ODbL-1.0" },
    ];
    const out = parseParkApiV3(
      mobidataFeed(),
      {
        main: [sitesWith((items) => items.filter((s) => s["id"] === 19776))],
        sources: [Buffer.from(JSON.stringify(sources))],
        spots: [
          spotsWith(([attached, live]) => [
            { ...live, parking_site_id: 19776 },
            {
              ...live,
              id: 763,
              parking_site_id: 19776,
              source_id: undefined,
              source_uid: "city",
              original_uid: "B",
              realtime_status: "UNKNOWN",
            },
            { ...attached, parking_site_id: 19776, source_id: 12, original_uid: "C" },
          ]),
        ],
      },
      parseContext(FETCHED),
    );
    expect(sealFailures([...out.features, ...out.observations])).toEqual([]);
    const city = { publisher: "City", recordId: "66", license: "CC-BY-4.0" };
    const operator = {
      publisher: "Bay operator",
      recordId: "Toräckerstraße_11",
      license: "ODbL-1.0",
    };
    const second = { ...city, recordId: "B" };
    const third = { ...city, recordId: "C" };
    const feature = site(out, "19776")!;
    expect(feature["provenance"]).toMatchObject({ upstream: [city, operator, second, third] });
    expect(isPublicRecord(feature as unknown as EgressRecord)).toBe(false);
    expect(out.observations).toMatchObject([
      { property: "parking.available", provenance: { upstream: [city] } },
      { property: "parking.status", provenance: { upstream: [city] } },
      { subject: { componentKey: "spot:762" }, provenance: { upstream: [city, operator] } },
      { subject: { componentKey: "spot:763" }, provenance: { upstream: [city, second] } },
    ]);
    expect(out.observations.map((o) => isPublicRecord(o as unknown as EgressRecord))).toEqual([
      true,
      true,
      false,
      true,
    ]);
  });

  test("ParkAPI v3: a bay of a kept site is its space, with its live state", () => {
    drainSkipped(mobidataFeed().id);
    const out = withSpots(
      spotsWith(([attached, live]) => [
        // Moved onto a captured site, with the live state of another bay.
        {
          ...attached,
          parking_site_id: 19776,
          realtime_status: "AVAILABLE",
          has_realtime_data: true,
          realtime_data_updated_at: "2026-10-05T03:20:00Z",
        },
        { ...live, parking_site_id: 19776, realtime_status: "UNKNOWN" },
      ]),
    );
    const karstadt = site(out, "19776");
    expect(karstadt?.["components"]).toEqual([
      {
        key: "spot:5661",
        kind: "parking_space",
        name: [{ lang: "de", text: "Parkplatz" }],
        position: { type: "Point", coordinates: [9.6581032, 49.6244416] },
        details: { kind: "parking_space", v: 1, vehicleType: "car", userGroup: "disabled" },
      },
      expect.objectContaining({ key: "spot:762" }),
    ]);
    const spaces = Object.fromEntries(
      out.observations
        .filter((o) =>
          (o["subject"] as { componentKey?: string }).componentKey?.startsWith("spot:"),
        )
        .map((o) => [
          `${(o["subject"] as { componentKey: string }).componentKey} ${o["property"]}`,
          (o["result"] as { value: unknown }).value,
        ]),
    );
    expect(spaces).toEqual({
      "spot:5661 parking.available": 1,
      "spot:762 parking.status": "unknown",
    });
    // No bay stands alone.
    expect(out.features.filter((f) => String(f["id"]).includes(":spot/"))).toEqual([]);
    expect(drainSkipped(mobidataFeed().id)).toEqual({ unlicensed: 1 });
  });

  test("ParkAPI v3: interleaved bays keep their order per site and repeated IDs keep both readings", () => {
    const out = withSpots(
      spotsWith(([attached, live, alone]) => [
        { ...live, parking_site_id: 19776, name: "First" },
        { ...attached, parking_site_id: 19780 },
        { ...alone, parking_site_id: "19776" },
        { ...live, parking_site_id: 19776, name: "Later", realtime_status: "AVAILABLE" },
      ]),
    );
    expect(site(out, "19776")?.["components"]).toMatchObject([
      { key: "spot:762", name: [{ text: "First" }] },
      { key: "spot:141" },
    ]);
    expect(site(out, "19780")?.["components"]).toMatchObject([{ key: "spot:5661" }]);
    const bayReadings = out.observations.filter(
      (o) => (o["subject"] as { componentKey?: string }).componentKey === "spot:762",
    );
    expect(bayReadings).toMatchObject([{ result: { value: 0 } }, { result: { value: 1 } }]);
  });

  test("ParkAPI v3: a bay of no kept site is a site of one space", () => {
    const out = withSpots(fixture("parkapi-v3-spots.json"));
    // Bay 5661's site 17760 is not in the trimmed capture.
    expect(site(out, "spot/5661")).toMatchObject({
      type: "off_street",
      details: { capacityTotal: 1, layout: "surface" },
      components: [{ key: "car:disabled" }],
    });
    expect(site(out, "spot/762")).toMatchObject({ type: "on_street" });
    expect(readings(out, "spot/762")).toEqual({ "parking.available": 0 });
    expect(site(out, "spot/141")?.["details"]).toMatchObject({
      outline: { geometry: { type: "Polygon" } },
    });
    expect(readings(out, "spot/141")).toEqual({});
  });

  test("ParkAPI v3: a bay is counted by why it is dropped, and a state ParkAPI does not define", () => {
    drainSkipped(mobidataFeed().id);
    withSpots(
      spotsWith(([attached, live, alone]) => [
        { ...attached, lat: null },
        { ...live, realtime_status: "BLOCKED" },
        { ...alone, purpose: "BIKE" },
        { ...alone, id: undefined },
      ]),
    );
    expect(drainSkipped(mobidataFeed().id)).toEqual({
      no_geometry: 1,
      malformed: 1,
      unknown_value: 1,
      unlicensed: 1,
    });
  });
});
