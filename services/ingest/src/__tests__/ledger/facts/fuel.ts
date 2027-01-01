import { category, point, reading } from "../select.js";
import type { SlotFacts } from "./index.js";

const price = (amount: string, per: "L" | "kg") => ({
  type: "money",
  amount,
  currency: "EUR",
  per,
});
const sold = (...keys: string[]) => keys.map((key) => ({ key }));

export const facts: SlotFacts = {
  "fuel/minetur": [
    {
      // `Horario` "L: 24H" says Monday alone, which the large brands write for every day.
      record: "es-minetur-fuel:15083",
      expect: {
        name: [{ lang: "es", text: "ALAS CENTRAL" }],
        location: { ...point(0.910639, 41.00725), admin: { country: "ES" } },
        access: { audience: "public" },
      },
    },
    { record: "es-minetur-fuel:15083", expect: { openingHours: null } },
    {
      record: "es-minetur-fuel:15959",
      expect: { location: point(-3.383806, 40.490167), openingHours: { osm: "24/7" } },
    },
    {
      // Published 03/10/2026 23:54:02 by a clock in Madrid, two hours ahead in summer.
      record: reading("15083", "fuel.price", "diesel"),
      expect: {
        result: price("1.730", "L"),
        phenomenonTime: { instant: "2026-10-03T21:54:02Z" },
      },
    },
    { record: reading("15083", "fuel.price", "cng"), expect: { result: price("1.850", "kg") } },
    { record: reading("15083", "fuel.price", "lng"), expect: { result: price("1.800", "kg") } },
    { record: reading("15083", "fuel.price", "lpg"), expect: { result: price("0.935", "L") } },
  ],
  "fuel/prix-carburants": [
    {
      // SP95 and GPLc have ruptures of type "definitive": the station gave them up.
      record: "fr-prixcarburants-fuel:89100001",
      expect: {
        location: {
          ...point(3.309, 48.183),
          address: { street: "84 ROUTE DE MAILLOT", postalCode: "89100", city: "Sens" },
        },
        components: sold("diesel", "e10", "sp98", "e85"),
      },
    },
    {
      // GPLc has been out since 2018 by a rupture of type "temporaire".
      record: reading("82800001", "fuel.product_available", "lpg"),
      expect: { result: { type: "boolean", value: false } },
    },
    {
      // 2026-10-17 09:27:00 in Paris, whatever offset the export puts behind it.
      record: reading("38230003", "fuel.price", "e10"),
      expect: {
        result: price("2.110", "L"),
        phenomenonTime: { instant: "2026-10-17T07:27:00Z" },
      },
    },
    {
      // The counter is closed on every day, and the card terminal takes payment round the clock.
      record: "fr-prixcarburants-fuel:38230003",
      expect: { openingHours: { osm: "24/7" } },
    },
    {
      // `pop` A, and GNV among the services, which is natural gas.
      record: "fr-prixcarburants-fuel:84550004",
      expect: {
        location: { roads: [{ class: "motorway" }] },
        components: sold("diesel", "e10", "sp98", "e85", "lpg", "cng"),
        details: { truckSuitable: true },
      },
    },
    {
      record: "fr-prixcarburants-fuel:57580002",
      expect: {
        openingHours: { osm: "Mo-Th 08:30-12:00,14:00-19:00; Fr-Sa 08:30-19:00; Su off" },
      },
    },
  ],
  "fuel/tankerkoenig": [
    {
      record: reading("474e5046-deaf-4f9b-9a32-9797b778f047", "facility.open_status"),
      expect: { result: category("closed") },
    },
    {
      // e5 `false` is not sold, e10 `null` is not known.
      record: "de-tankerkoenig-fuel:60c0eefa-d2a8-4f5c-82cc-b5244ecae955",
      expect: { location: point(13.49702, 52.53601), components: sold("e5", "diesel") },
    },
    {
      record: reading("60c0eefa-d2a8-4f5c-82cc-b5244ecae955", "fuel.product_available", "e5"),
      expect: { result: { type: "boolean", value: false } },
    },
    {
      record: reading("60c0eefa-d2a8-4f5c-82cc-b5244ecae955", "fuel.price", "diesel"),
      expect: { result: price("1.189", "L"), phenomenonTime: { instant: "2026-10-04T01:20:00Z" } },
    },
  ],
  "fuel/econtrol": [
    {
      record: "at-econtrol-fuel:4311",
      expect: {
        name: [{ lang: "de", text: "boesch energy,  turmöl" }],
        location: {
          ...point(16.3157915, 48.2231967),
          address: { street: "Hernalser Hauptstrasse 173-175", postalCode: "1170", city: "Wien" },
        },
        openingHours: { osm: "24/7" },
        components: [{ key: "diesel", details: { service: "self", per: "L" } }],
      },
    },
    {
      record: "at-econtrol-fuel:1354905",
      expect: { components: [{ key: "diesel", details: { service: "served" } }] },
    },
    {
      record: reading("4311", "fuel.price", "diesel"),
      expect: { result: price("2.154", "L") },
    },
    // Listed with no price: the calculator shows those of the five cheapest alone.
    { record: "at-econtrol-fuel:437497", expect: { components: null } },
  ],
  "fuel/overpass": [
    {
      record: "osm-fuel:node/64707597",
      expect: {
        location: point(13.421876, 52.5138544),
        openingHours: { osm: "24/7" },
        components: sold("diesel", "e5", "e10", "sp100", "lpg"),
      },
    },
    {
      // A way at its centre; CNG and biogas are sold by weight, lorry diesel at its own pumps.
      record: "osm-fuel:way/30051409",
      expect: {
        location: { ...point(13.428834, 52.5687487), geometryOrigin: "derived" },
        components: sold("diesel", "e5", "e10", "sp98", "lpg", "cng", "cng_bio", "diesel:hgv"),
      },
    },
    {
      record: "osm-fuel:node/308811402",
      expect: {
        access: { audience: "customers" },
        openingHours: { osm: "PH,Mo-Su 06:00-22:00" },
      },
    },
    // Mapped without a single `fuel:*` tag.
    { record: "osm-fuel:node/101387833", expect: { components: null } },
  ],
};
