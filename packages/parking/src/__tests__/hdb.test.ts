import { __resetSkips, drainSkipped, type ParseOutput } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { parseHdb, svy21ToWgs84 } from "../formats/hdb.js";
import { fixture, hdbFeed, parseContext } from "./helpers/parking-feed.js";
import { sealFailures } from "./helpers/seal.js";

const FETCHED = "2026-05-23T02:00:00Z";

function parse(sites: Buffer[], status: Buffer[]): ParseOutput {
  const out = parseHdb(hdbFeed(), { sites, status }, parseContext(FETCHED));
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const both = () => parse([fixture("singapore-static.json")], [fixture("singapore-live.json")]);

const site = (out: ParseOutput, stationId: string) =>
  out.features.find((f) => String(f["id"]).endsWith(`:${stationId}`));

/** `[property, area key or "site", value]` of each reading of a site. */
function readings(out: ParseOutput, stationId: string) {
  return out.observations
    .filter(
      (o) => (o["subject"] as { featureId: string }).featureId === site(out, stationId)?.["id"],
    )
    .map((o) => [
      o["property"],
      (o["subject"] as { componentKey?: string }).componentKey ?? "site",
      (o["result"] as { value: unknown }).value,
    ]);
}

const areas = (out: ParseOutput, stationId: string) =>
  (
    (site(out, stationId)?.["components"] ?? []) as {
      key: string;
      details: { capacity?: number };
    }[]
  ).map((c) => [c.key, c.details.capacity]);

describe("hdb", () => {
  test("HDB: SVY21 converts to WGS84 within 1e-6 and SGT times become UTC", () => {
    // Reference points from PROJ, EPSG:3414 to EPSG:4326.
    const acb = svy21ToWgs84(31490.4942, 30314.7936);
    expect(Math.abs(acb.lon - 103.85411805)).toBeLessThan(1e-6);
    expect(Math.abs(acb.lat - 1.301063272)).toBeLessThan(1e-6);
    const bbb = svy21ToWgs84(37976.93, 16207.8147);
    expect(Math.abs(bbb.lon - 103.727358)).toBeLessThan(1e-6);
    expect(Math.abs(bbb.lat - 1.359722046)).toBeLessThan(1e-6);

    const out = both();
    const location = site(out, "ACB")?.["location"] as { geometry: { coordinates: number[] } };
    const [lon, lat] = location.geometry.coordinates as [number, number];
    expect(Math.abs(lon - 103.85411805)).toBeLessThan(1e-6);
    expect(Math.abs(lat - 1.301063272)).toBeLessThan(1e-6);
    // `update_datetime` "2026-05-23T09:59:30" is Singapore time.
    const reading = out.observations.find((o) =>
      String((o["subject"] as { featureId: string }).featureId).endsWith(":ACB"),
    );
    expect(reading?.["phenomenonTime"]).toEqual({ instant: "2026-05-23T01:59:30Z" });
  });

  test("HDB: motorcycle and heavy-vehicle lots are their own areas", () => {
    const out = both();
    expect(areas(out, "ACB")).toEqual([
      ["car:any", 120],
      ["motorcycle:any", 10],
      ["car:short_term", undefined],
    ]);
    expect(readings(out, "ACB")).toEqual([
      ["parking.available", "site", 45],
      ["parking.available", "car:any", 45],
      ["parking.available", "motorcycle:any", 3],
    ]);
    const heavy = parse(
      [fixture("singapore-static.json")],
      [
        Buffer.from(
          JSON.stringify({
            items: [
              {
                timestamp: "2026-05-23T10:00:00+08:00",
                carpark_data: [
                  {
                    carpark_number: "BBB",
                    update_datetime: "2026-05-23T09:59:35",
                    carpark_info: [
                      { total_lots: "60", lot_type: "C", lots_available: "20" },
                      { total_lots: "4", lot_type: "H", lots_available: "5" },
                    ],
                  },
                ],
              },
            ],
          }),
        ),
      ],
    );
    expect(areas(heavy, "BBB")).toEqual([
      ["car:any", 60],
      ["truck:any", 4],
      ["car:short_term", undefined],
    ]);
    // Five free of four heavy-vehicle lots is no reading.
    expect(readings(heavy, "BBB")).toEqual([
      ["parking.available", "site", 20],
      ["parking.available", "car:any", 20],
    ]);
  });

  test("HDB: a car park's type, gantry height and free parking are kept", () => {
    const out = both();
    expect(site(out, "ACB")).toMatchObject({
      name: [{ lang: "en", text: "Blk 270/271 Albert Centre Basement Car Park" }],
      location: { address: { text: "BLK 270/271 ALBERT CENTRE BASEMENT CAR PARK", country: "SG" } },
      details: {
        layout: "underground",
        capacityTotal: 120,
        heightLimit: { value: 1.8, unit: "m" },
      },
    });
    expect(site(out, "ACB")?.["details"]).not.toHaveProperty("tariffText");
    const bbb = site(out, "BBB");
    expect(bbb).toMatchObject({
      details: {
        layout: "surface",
        tariffText: [{ lang: "en", text: "Free parking: SUN & PH FR 7AM-10.30PM" }],
      },
    });
    // Free on Sundays and holidays only: not a free car park.
    expect(bbb).not.toHaveProperty("access");
    expect(bbb?.["details"]).not.toHaveProperty("heightLimit");
  });

  test("HDB: car lots without a count above zero give no site readings", () => {
    const out = parse(
      [fixture("singapore-static.json")],
      [
        Buffer.from(
          JSON.stringify({
            items: [
              {
                carpark_data: [
                  {
                    carpark_number: "ACB",
                    update_datetime: "2026-05-23T09:59:30",
                    carpark_info: [
                      { total_lots: "0", lot_type: "C", lots_available: "0" },
                      { total_lots: "10", lot_type: "Y", lots_available: "3" },
                    ],
                  },
                ],
              },
            ],
          }),
        ),
      ],
    );
    expect(areas(out, "ACB")).toEqual([
      ["motorcycle:any", 10],
      ["car:short_term", undefined],
    ]);
    expect(site(out, "ACB")?.["details"]).not.toHaveProperty("capacityTotal");
    expect(readings(out, "ACB")).toEqual([["parking.available", "motorcycle:any", 3]]);
  });

  test("HDB: sites without the live payload have no lot areas and no readings", () => {
    const out = parse([fixture("singapore-static.json")], []);
    expect(out.features).toHaveLength(2);
    expect(out.observations).toEqual([]);
    expect(areas(out, "ACB")).toEqual([["car:short_term", undefined]]);
  });

  test("HDB: a car park listed twice keeps the lots of both, each dated by its entry", () => {
    const live = Buffer.from(
      JSON.stringify({
        items: [
          {
            timestamp: "2026-05-23T10:00:00+08:00",
            carpark_data: [
              {
                carpark_number: "ACB",
                update_datetime: "2026-05-23T09:59:30",
                carpark_info: [{ lot_type: "C", total_lots: "120", lots_available: "45" }],
              },
              // No time of its own: the snapshot's.
              {
                carpark_number: "ACB",
                carpark_info: [{ lot_type: "Y", total_lots: "10", lots_available: "3" }],
              },
            ],
          },
        ],
      }),
    );
    const out = parse([fixture("singapore-static.json")], [live]);
    expect(readings(out, "ACB")).toEqual([
      ["parking.available", "site", 45],
      ["parking.available", "car:any", 45],
      ["parking.available", "motorcycle:any", 3],
    ]);
    const times = out.observations.map((o) => (o["phenomenonTime"] as { instant: string }).instant);
    expect(times).toEqual(["2026-05-23T01:59:30Z", "2026-05-23T01:59:30Z", "2026-05-23T02:00:00Z"]);
  });

  test("HDB: short-term parking hours, night parking and decks", () => {
    const out = parse([fixture("singapore-static.json")], []);
    expect(site(out, "ACB")).toMatchObject({
      components: [{ key: "car:short_term", details: { hours: { osm: "24/7" } } }],
      details: { levels: 1, usage: ["overnight"] },
    });
    // A surface car park has no decks.
    expect(site(out, "BBB")?.["details"]).not.toHaveProperty("levels");
    const table = JSON.parse(fixture("singapore-static.json").toString("utf8"));
    const records = table.result.records as Record<string, unknown>[];
    __resetSkips();
    const spans = parse(
      [
        Buffer.from(
          JSON.stringify({
            ...table,
            result: {
              ...table.result,
              records: [
                { ...records[0], short_term_parking: "7AM-10.30PM", night_parking: "NO" },
                { ...records[1], short_term_parking: "NO" },
              ],
            },
          }),
        ),
      ],
      [],
    );
    expect(site(spans, "ACB")?.["components"]).toEqual([
      expect.objectContaining({
        details: expect.objectContaining({ hours: { osm: "07:00-22:30" } }),
      }),
    ]);
    expect(site(spans, "ACB")?.["details"]).not.toHaveProperty("usage");
    expect(site(spans, "BBB")).not.toHaveProperty("components");
    expect(drainSkipped(hdbFeed().id)).toEqual({});
  });
});

describe("hdb skips", () => {
  beforeEach(() => __resetSkips());

  const json = (value: unknown) => Buffer.from(JSON.stringify(value));
  const table = (records: unknown[]) => json({ result: { records } });
  const live = (carparks: unknown[]) => json({ items: [{ carpark_data: carparks }] });
  const carPark = (
    car_park_no: string,
    x_coord: unknown,
    y_coord: unknown,
    car_park_type = "SURFACE CAR PARK",
  ) => ({
    car_park_no,
    address: `CAR PARK ${car_park_no}`,
    x_coord,
    y_coord,
    car_park_type,
  });
  const availability = (
    carpark_number: string,
    lotTypes: string[],
    update_datetime = "2026-05-23T09:59:30",
  ) => ({
    carpark_number,
    update_datetime,
    carpark_info: lotTypes.map((lot_type) => ({ total_lots: "10", lot_type, lots_available: "4" })),
  });

  test.each([
    ["2026-05-23T09:59:30", "2026-05-23T09:59:50", "2026-05-23T01:59:30Z"],
    [undefined, "2026-05-23T09:59:50", "2026-05-23T01:59:50Z"],
    [undefined, undefined, FETCHED],
  ])(
    "both car counts use the car entry time %s or its own snapshot %s",
    (update_datetime, timestamp, expected) => {
      const motorcycle = availability("ACB", ["Y"], "2026-05-23T09:59:01");
      const car = { ...availability("ACB", ["C"]), update_datetime };
      const out = parse(
        [fixture("singapore-static.json")],
        [live([motorcycle]), json({ items: [{ timestamp, carpark_data: [car] }] })],
      );
      expect(out.observations).toMatchObject([
        { phenomenonTime: { instant: expected } },
        {
          subject: { componentKey: "motorcycle:any" },
          phenomenonTime: { instant: "2026-05-23T01:59:01Z" },
        },
        { subject: { componentKey: "car:any" }, phenomenonTime: { instant: expected } },
      ]);
      expect(out.observations[0]?.["subject"]).not.toHaveProperty("componentKey");
    },
  );

  test("a nonfinite projection is malformed and leaves valid neighbours intact", () => {
    const out = parse(
      [table([carPark("A", "1e308", "37976.93"), carPark("B", "16207.8147", "37976.93")])],
      [],
    );
    expect(out.features).toHaveLength(1);
    expect(site(out, "B")).toBeDefined();
    expect(drainSkipped(hdbFeed().id)).toEqual({ malformed: 1 });
  });

  test("short-term clocks require hours from 1 to 12 and minutes below 60", () => {
    const hours = ["13AM-10PM", "7AM-10.99PM", "0AM-1PM", "12AM-12:59PM"];
    const out = parse(
      [
        table(
          hours.map((short_term_parking, i) => ({
            ...carPark(String(i), "16207.8147", "37976.93"),
            short_term_parking,
          })),
        ),
      ],
      [],
    );
    expect(out.features).toHaveLength(4);
    for (const id of ["0", "1", "2"]) expect(site(out, id)).not.toHaveProperty("components");
    expect(site(out, "3")).toMatchObject({
      components: [{ key: "car:short_term", details: { hours: { osm: "00:00-12:59" } } }],
    });
    expect(drainSkipped(hdbFeed().id)).toEqual({ unknown_value: 3 });
  });

  test("HDB: a car park without a point has no geometry; one outside Singapore or without a number is malformed", () => {
    const out = parse(
      [
        table([
          carPark("A", "0", "0"),
          carPark("B", "", "30000"),
          carPark("C", "east", "30000"),
          carPark("D", "900000", "900000"),
          { address: "NO NUMBER", x_coord: "30314.7936", y_coord: "31490.4942" },
        ]),
      ],
      // A's availability is not counted again.
      [live([availability("A", ["C"])])],
    );
    expect(out.features).toEqual([]);
    expect(drainSkipped(hdbFeed().id)).toEqual({ no_geometry: 2, malformed: 3 });
  });

  test("HDB: the availability of a car park the table lacks has no site", () => {
    const out = parse(
      [fixture("singapore-static.json")],
      [live([availability("ACB", ["C"]), availability("ZZ9", ["C"]), { carpark_info: [] }])],
    );
    expect(out.features).toHaveLength(2);
    expect(drainSkipped(hdbFeed().id)).toEqual({ no_geometry: 1, malformed: 1 });
  });

  test("HDB: a lot type, car park type or time it cannot read is an unknown value", () => {
    const out = parse(
      [table([carPark("E", "30314.7936", "31490.4942", "SURFACE/MULTI-STOREY CAR PARK")])],
      [live([availability("E", ["C", "L"], "at noon")])],
    );
    expect(areas(out, "E")).toEqual([["car:any", 10]]);
    expect(out.observations[0]?.["phenomenonTime"]).toEqual({ instant: FETCHED });
    expect(drainSkipped(hdbFeed().id)).toEqual({ unknown_value: 3 });
  });

  test("HDB: the fixtures skip nothing", () => {
    both();
    expect(drainSkipped(hdbFeed().id)).toEqual({});
  });

  test("HDB: a car park or lot list of another JSON type is malformed, not a failed poll", () => {
    const table = JSON.parse(fixture("singapore-static.json").toString("utf8"));
    table.result.records[0].short_term_parking = 7;
    const live = JSON.parse(fixture("singapore-live.json").toString("utf8"));
    live.items[0].carpark_data[0].carpark_info = 3;
    const out = parse([Buffer.from(JSON.stringify(table))], [Buffer.from(JSON.stringify(live))]);
    expect(out.features).toHaveLength(both().features.length - 1);
    expect(sealFailures([...out.features, ...out.observations])).toEqual([]);
    expect(drainSkipped(hdbFeed().id)).toEqual({ malformed: 2 });
  });
});
