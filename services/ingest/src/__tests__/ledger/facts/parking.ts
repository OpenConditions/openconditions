import { expect } from "vitest";
import { category, point, quantity, reading, silentOn } from "../select.js";
import type { SlotFacts } from "./index.js";

const spaces = (value: number) => ({ result: { type: "count", value } });
const at = (instant: string) => ({ phenomenonTime: { instant } });
const area = (vehicleType: string, userGroup: string, capacity: number) => ({
  details: { vehicleType, userGroup, capacity },
});
const francs = (amount: string) => ({ price: { amount, currency: "CHF" } });

export const facts: SlotFacts = {
  "parking/geojson": [
    {
      // "490 (79%)" at 5.10.2026 5:11 in Salzburg.
      record: reading("22101", "parking.available"),
      expect: { ...spaces(490), ...at("2026-10-05T03:11:00Z") },
    },
    {
      // `BELEGUNG_TENDENZ` fallend: the car park is emptying.
      record: reading("22163", "parking.trend"),
      expect: { result: category("clearing") },
    },
    {
      record: "at-5-salzburg-parking:22159",
      expect: {
        type: "park_and_ride",
        name: [{ lang: "de", text: "Park & Ride Süd" }],
        location: point(13.07152624, 47.76983285),
      },
    },
    {
      // `KAPAZITAET` null: free spaces do not say how many there are.
      record: "at-5-salzburg-parking:22101",
      expect: { details: silentOn("capacityTotal") },
    },
  ],
  "parking/json": [
    {
      // The record's own field of its position writes the latitude first.
      record: "es-ct-barcelona-parking:99400388847",
      expect: {
        name: [{ lang: "ca", text: "Aparcament Nuñez i Navarro Geigle *Dr Roux" }],
        location: {
          ...point(2.1303312258240137, 41.39750903720464),
          address: { street: "C Doctor Roux", houseNumber: "69", postalCode: "08017" },
        },
      },
    },
  ],
  "parking/csv": [
    {
      // "344 (de las cuales, 10 para coche eléctrico)", in Latin-1.
      record: "es-md-madrid-parking:11483771",
      expect: {
        type: "park_and_ride",
        name: [{ lang: "es", text: "Aparcamiento disuasorio Aviación Española" }],
        location: point(-3.783621006318095, 40.38323792632855),
        details: { capacityTotal: 344 },
      },
    },
    {
      // "146 Residenciales 130 Rotacionales"
      record: "es-md-madrid-parking:13465",
      expect: {
        components: [area("car", "residents", 146), area("car", "any", 130)],
        details: silentOn("capacityTotal"),
      },
    },
    {
      // "Plazas: 501  Actualmente Cerrado"
      record: "es-md-madrid-parking:11750494",
      expect: { lifecycle: "temporarily_closed", details: { capacityTotal: 501 } },
    },
  ],
  "parking/parkapi-v3": [
    {
      // A lorry park among the car sites, full since 03:28.
      record: "de-bw-mobidata-parking:50294",
      expect: {
        type: "truck_parking",
        location: point(6.216436, 50.816937),
        access: { payment: ["free"] },
        components: [area("truck", "any", 90)],
      },
    },
    {
      record: reading("50294", "parking.available"),
      expect: { ...spaces(0), ...at("2026-10-05T03:28:48Z") },
    },
    {
      // 820 spaces are free in a car park that is shut.
      record: reading("19780", "parking.status"),
      expect: { result: category("closed") },
    },
    {
      record: "de-bw-mobidata-parking:19780",
      expect: {
        details: { capacityTotal: 843, heightLimit: { value: 2.1, unit: "m" } },
        provenance: { upstream: [{ publisher: "Stadt Karlsruhe", license: "CC-BY-4.0" }] },
      },
    },
    {
      // 143 free of 137: the source counts 147 spaces today.
      record: reading("16590", "parking.available"),
      expect: spaces(143),
    },
    {
      // One bay for disabled people on a street, `TAKEN`.
      record: reading("spot/762", "parking.available"),
      expect: { ...spaces(0), ...at("2026-10-17T11:29:13Z") },
    },
    {
      record: "de-bw-mobidata-parking:spot/762",
      expect: {
        type: "on_street",
        components: [{ details: { userGroup: "disabled" } }],
        details: { capacityTotal: 1 },
      },
    },
  ],
  "parking/datex2": [
    {
      record: "nl-ndw-truck-parking:NL-12_421",
      expect: {
        location: point(6.108905, 51.39038),
        name: [{ lang: "nl", text: "Truckstop Venlo" }],
        // 12 more are for refrigerated loads alone.
        components: [area("truck", "any", 390)],
        details: {
          securityRating: { scheme: "eu_label", level: "3" },
          entrances: [{ point: { coordinates: [6.1081944, 51.390896] } }],
        },
      },
    },
    {
      record: reading("NL-12_413", "parking.available"),
      expect: { ...spaces(13), ...at("2026-10-05T03:25:39Z") },
    },
    {
      record: reading("NL-12_413", "parking.occupancy_pct"),
      expect: { result: quantity(48, "%") },
    },
    {
      // "Tarief per uur": 1.00 for each 3600 seconds.
      record: "nl-ndw-truck-parking:NL-12_421:1",
      expect: {
        currency: "EUR",
        elements: [
          {
            components: [{ type: "parking_time", price: { amount: "1.00" }, stepSize: 3600 }],
          },
        ],
      },
    },
  ],
  "parking/datex2-light": [
    {
      // UTF-8 that was encoded twice.
      record: "de-nw-mobidrom-parkride-parking:park-and-ride-bonn-743457",
      expect: {
        name: [{ lang: "de", text: "Tannenbusch-Süd" }],
        location: {
          ...point(7.055771087, 50.7430836637),
          address: { text: "Hohe Straße, Bonn" },
        },
        access: { payment: ["free"] },
      },
    },
    {
      // Latitude 6.9, longitude 51.5: the two are swapped.
      record: "de-nw-mobidrom-parkride-parking:park-and-ride-vrr-1201",
      expect: {
        location: point(6.936064, 51.504094),
        details: { stops: [{ scheme: "ifopt", id: "de:05512:3337" }] },
      },
    },
    {
      record: reading("park-and-ride-vrr-33461", "parking.available"),
      expect: spaces(116),
    },
    {
      // Three bays for disabled people, and none for women or families.
      record: "de-nw-mobidrom-parkride-parking:park-and-ride-vrr-33461",
      expect: {
        components: [area("car", "disabled", 3)],
        details: { capacityTotal: 195 },
      },
    },
  ],
  "parking/overpass": [
    {
      record: "osm-parking:node/1725394191",
      expect: {
        location: point(8.4015944, 49.0089787),
        components: [area("car", "disabled", 5), area("car", "women", 20)],
        details: {
          layout: "multi_storey",
          capacityTotal: 330,
          heightLimit: { value: 2.1, unit: "m" },
        },
      },
    },
    {
      record: "osm-parking:way/4706466",
      expect: {
        type: "park_and_ride",
        location: { geometryOrigin: "derived" },
        access: { audience: "public", payment: ["free"] },
      },
    },
    {
      record: "osm-parking:node/25308684",
      expect: { access: { audience: "private" } },
    },
  ],
  "parking/db-bahnpark": [
    {
      // Clearance in centimetres, as strings of binary fractions.
      record: "de-db-bahnpark-parking:100",
      expect: {
        location: point(13.369, 52.525),
        components: [
          area("car", "any", 920),
          area("car", "disabled", 16),
          { details: { userGroup: "ev_charging" } },
        ],
        details: { heightLimit: { value: 2, unit: "m" }, widthLimit: { value: 2.3, unit: "m" } },
      },
    },
    {
      // Out of service, with a total of 0.
      record: "de-db-bahnpark-parking:300",
      expect: { lifecycle: "temporarily_closed", details: silentOn("capacityTotal") },
    },
    {
      record: "de-db-bahnpark-parking:100:1",
      expect: {
        currency: "EUR",
        elements: [
          {
            components: [{ type: "flat", price: { amount: "3.00" } }],
            restrictions: { maxDuration: { value: 1, unit: "h" } },
          },
          {
            components: [{ price: { amount: "18.00" } }],
            restrictions: { maxDuration: { value: 1, unit: "d" } },
          },
          {
            components: [{ price: { amount: "140.00" } }],
            restrictions: {
              maxDuration: { value: 1, unit: "mo" },
              userGroups: ["long_term"],
            },
          },
        ],
      },
    },
  ],
  "parking/rdw": [
    {
      // The specification's 320 spaces and 200 cm, not the area's 300 and 1.95.
      record: "nl-rdw-parking:100/G1",
      expect: {
        location: point(4.89, 52.37),
        components: [
          area("car", "any", 320),
          { details: { userGroup: "ev_charging" } },
          { details: { userGroup: "disabled" } },
        ],
        details: { capacityTotal: 320, heightLimit: { value: 2, unit: "m" } },
      },
    },
    { record: "nl-rdw-parking:200/P1", expect: { type: "park_and_ride" } },
    {
      // No car gets in under 12 centimetres.
      record: "nl-rdw-parking:300/C1",
      expect: { details: silentOn("heightLimit") },
    },
    {
      record: "nl-rdw-parking:300/C1",
      expect: { details: { capacityTotal: 50, usage: ["carpool"] } },
    },
  ],
  "parking/sbb": [
    {
      record: "ch-sbb-parking:6e189b1d-1424-41f2-92f7-efc2daa960de",
      expect: {
        location: point(8.503713, 46.599056),
        openingHours: { osm: "Mo-Su 07:15-02:00" },
        components: [area("car", "any", 38), area("car", "disabled", 2)],
        details: { maxStay: { value: 1080, unit: "min" } },
      },
    },
    {
      // 5 rappen for each 6 minutes, and at most 12 francs a day.
      record: "ch-sbb-parking:ef3699d3-2e29-431d-ad4b-df64551c2caa:1",
      expect: {
        currency: "CHF",
        elements: [
          { components: [{ type: "parking_time", ...francs("0.50"), stepSize: 360 }] },
          {
            components: [{ type: "flat", ...francs("12.00") }],
            restrictions: { maxDuration: { value: 1, unit: "d" } },
          },
        ],
      },
    },
    {
      // The seventh hour is free.
      record: "ch-sbb-parking:0057697d-defb-4ce6-94fa-6c0a14bb5372:1",
      expect: {
        elements: [
          { components: [francs("1.00")], restrictions: { maxDuration: { value: 360 } } },
          {
            components: [francs("0.00")],
            restrictions: { minDuration: { value: 360 }, maxDuration: { value: 420 } },
          },
          { components: [francs("2.00")], restrictions: { minDuration: { value: 420 } } },
          { components: [francs("8.00")] },
        ],
      },
    },
    {
      record: reading("f35490f4-f622-4881-90d0-f4041bdeef78", "parking.occupancy_pct"),
      expect: { result: quantity(expect.closeTo(39.856, 2) as unknown as number, "%") },
    },
  ],
  "parking/opendatahub": [
    {
      record: reading("MR-014", "parking.occupied"),
      expect: { ...spaces(200), ...at("2026-05-23T11:50:00Z") },
    },
    {
      record: reading("MR-014", "parking.available"),
      expect: { ...spaces(50), ...at("2026-05-23T11:55:00Z") },
    },
    {
      // Its one count is ninety minutes old, so only the place is left.
      record: "it-32-opendatahub-parking:BR-007",
      expect: {
        location: point(11.66, 46.71),
        details: { layout: "surface", capacityTotal: 120 },
      },
    },
  ],
  "parking/taipei": [
    {
      // TWD97 metres; entrances in degrees, their latitude under `Xcod`.
      record: "tw-tpe-pma-parking:TPE0002",
      expect: {
        name: [{ lang: "zh-Hant", text: "嘟嘟房世貿一館站停車場" }],
        location: {
          geometry: { coordinates: [expect.closeTo(121.56198, 4), expect.closeTo(25.03317, 4)] },
        },
        components: [
          area("car", "any", 335),
          area("motorcycle", "any", 0),
          area("bus", "any", 0),
          area("any", "disabled", 6),
          area("any", "family", 6),
          area("any", "ev_charging", 7),
        ],
        details: { entrances: [{ point: { coordinates: [121.5622, 25.0331] } }] },
      },
    },
    {
      // "Sat Nov 07 16:10:00 CST 2026", which is Taiwan's standard time.
      record: reading("TPE0006", "parking.available", "car:any"),
      expect: { ...spaces(0), phenomenonTime: { instant: "2026-11-07T08:10:00.000Z" } },
    },
    {
      record: reading("TPE0006", "parking.available", "motorcycle:any"),
      expect: spaces(2),
    },
  ],
  "parking/hdb": [
    {
      // SVY21 metres, and a gantry of 1.8 metres.
      record: "sg-hdb-parking:ACB",
      expect: {
        location: {
          geometry: { coordinates: [expect.closeTo(103.854118, 5), expect.closeTo(1.301063, 5)] },
        },
        details: {
          layout: "underground",
          capacityTotal: 120,
          heightLimit: { value: 1.8, unit: "m" },
        },
      },
    },
    {
      // 09:59:30 in Singapore, whose clock the lots' time leaves out.
      record: reading("ACB", "parking.available"),
      expect: { ...spaces(45), ...at("2026-05-23T01:59:30Z") },
    },
    { record: reading("ACB", "parking.available", "motorcycle:any"), expect: spaces(3) },
    {
      // A gantry height of 0 is no gantry.
      record: "sg-hdb-parking:BBB",
      expect: {
        details: {
          layout: "surface",
          tariffText: [{ text: "Free parking: SUN & PH FR 7AM-10.30PM" }],
        },
      },
    },
    { record: "sg-hdb-parking:BBB", expect: { details: silentOn("heightLimit") } },
  ],
  "parking/utmc": [
    {
      record: "gb-eng-netraveldata-parking:CP1",
      expect: {
        location: point(-1.62522866852692, 54.9755208253257),
        details: { capacityTotal: 200 },
      },
    },
    {
      // `occupancy` counts the vehicles: 142 of 200.
      record: reading("CP1", "parking.available"),
      expect: { ...spaces(58), ...at("2012-01-13T12:19:32.419Z") },
    },
    {
      record: reading("CP2", "parking.status"),
      expect: { result: category("full") },
    },
  ],
  "parking/tfnsw": [
    {
      // 11:08:35 in Sydney in November, and 75 of 123 taken.
      record: reading("26", "parking.available"),
      expect: { ...spaces(48), ...at("2024-11-25T00:08:35Z") },
    },
    {
      // 1,150 cars on 1,144 spaces.
      record: reading("22", "parking.occupied"),
      expect: spaces(1150),
    },
    {
      // In July Sydney is an hour closer to UTC.
      record: reading("22", "parking.available"),
      expect: { ...spaces(0), ...at("2024-06-30T22:00:00Z") },
    },
    {
      record: "au-nsw-tfnsw-parking:26",
      expect: { type: "park_and_ride", location: point(150.9052577, -33.69304704) },
    },
  ],
  "parking/vegvesen-parkreg": [
    {
      // Seven paid spaces and three free of charge.
      record: "no-vegvesen-parking:32771",
      expect: {
        type: "on_street",
        location: { ...point(10.750878, 59.920798), address: { postalCode: "0178" } },
        operator: { name: [{ text: "P-NORGE AS" }] },
        details: { capacityTotal: 10 },
      },
    },
    {
      record: "no-vegvesen-parking:98316",
      expect: {
        name: [{ lang: "nb", text: "Gjesdalbakken 9 AS / Sparkjøp" }],
        components: [area("car", "disabled", 4)],
        details: { capacityTotal: 46 },
      },
    },
  ],
};
