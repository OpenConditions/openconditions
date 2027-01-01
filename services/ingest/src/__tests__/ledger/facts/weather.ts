import { expect } from "vitest";
import { category, point, quantity, reading } from "../select.js";
import type { SlotFacts } from "./index.js";

const at = (instant: string) => ({ phenomenonTime: { instant } });
const over = (start: string, end: string, aggregation: string) => ({
  phenomenonTime: { start, end },
  aggregation,
});

export const facts: SlotFacts = {
  "weather/fmi-weather": [
    {
      record: "fi-fmi-weather:101004",
      expect: {
        name: [{ lang: "fi", text: "Helsinki Kumpula" }],
        location: point(24.96131, 60.20307),
      },
    },
    {
      // The last of seven rows: 1794013200 is 01:00 UTC.
      record: reading("101004", "weather.air_temperature", "t2m"),
      expect: {
        result: quantity(1.4, "Cel"),
        ...over("2026-11-07T00:59:00Z", "2026-11-07T01:00:00Z", "mean"),
      },
    },
    {
      record: reading("101004", "weather.wind_gust", "wg_10min"),
      expect: {
        result: quantity(6.4, "m/s"),
        ...over("2026-11-07T00:50:00Z", "2026-11-07T01:00:00Z", "max"),
      },
    },
    {
      record: reading("100971", "weather.visibility", "vis"),
      expect: { result: quantity(20000, "m") },
    },
  ],
  "weather/eccc-swob": [
    {
      // 16.6 km/h over ten minutes.
      record: reading("8400416", "weather.wind_speed"),
      expect: {
        result: quantity(expect.closeTo(4.6111, 3) as unknown as number, "m/s"),
        ...over("2026-11-08T00:50:00Z", "2026-11-08T01:00:00Z", "mean"),
      },
    },
    {
      record: reading("8400416", "weather.air_temperature"),
      expect: { result: quantity(1.8, "Cel"), ...at("2026-11-08T01:00:00Z") },
    },
    {
      record: reading("8400416", "weather.precipitation_amount"),
      expect: {
        result: quantity(0, "mm"),
        ...over("2026-11-08T00:00:00Z", "2026-11-08T01:00:00Z", "sum"),
      },
    },
    {
      record: "ca-eccc-weather:8400416",
      expect: { name: [{ text: "ST ALBAN'S" }], location: point(-55.861122, 47.85773) },
    },
  ],
  "weather/dwd-cdc-10min": [
    {
      // Latin-1 in the station table. Its pressure column is -999 throughout.
      record: "de-dwd-cdc-weather:00044",
      expect: {
        name: [{ lang: "de", text: "Großenkneten" }],
        location: point(8.237, 52.9336),
        components: [{ key: "TT_10" }, { key: "TD_10" }, { key: "RF_10" }, { key: "RWS_10" }],
      },
    },
    {
      // `MESS_DATUM` 202611072220 is the end of the ten minutes, in UTC.
      record: reading("00044", "weather.air_temperature", "TT_10"),
      expect: {
        result: quantity(3.8, "Cel"),
        ...over("2026-11-07T22:10:00Z", "2026-11-07T22:20:00Z", "mean"),
      },
    },
    {
      record: reading("00011", "weather.wind_gust", "FX_10"),
      expect: { result: quantity(1, "m/s"), aggregation: "max" },
    },
    {
      record: reading("00011", "weather.wind_direction", "DD_10"),
      expect: { result: quantity(50, "deg") },
    },
  ],
  "weather/smhi-metobs": [
    {
      record: reading("113420", "weather.air_temperature", "1"),
      expect: { result: quantity(-9.5, "Cel"), ...at("2026-11-08T00:00:00Z") },
    },
    {
      // A station without a temperature value in this hour has no such reading, and 113420 no other.
      record: "se-smhi-weather:113420",
      expect: {
        name: [{ lang: "sv", text: "Särna A" }],
        location: point(13.1828, 61.6909),
        components: [{ key: "1" }],
      },
    },
    {
      record: reading("188790", "weather.wind_gust", "21"),
      expect: {
        result: quantity(21.7, "m/s"),
        ...over("2026-11-07T23:00:00Z", "2026-11-08T00:00:00Z", "max"),
      },
    },
    {
      // Marked Y, which SMHI gives a value it has not approved.
      record: reading("188790", "weather.visibility", "12"),
      expect: { result: quantity(16218, "m"), quality: { supplierCode: "Y" } },
    },
  ],
  "weather/digitraffic-weather": [
    {
      record: "fi-digitraffic-weather:1071",
      expect: { lifecycle: "temporarily_closed", location: point(25.166245, 60.226774) },
    },
    {
      record: reading("1071", "device.status"),
      expect: { result: category("offline"), ...at("2026-01-09T10:23:13Z") },
    },
    {
      record: "fi-digitraffic-weather:1001",
      expect: {
        name: [
          { lang: "fi", text: "Tie 1 Espoo, Nupuri" },
          { lang: "sv", text: "Väg 1 Esbo, Nuburböle" },
          { lang: "en", text: "Road 1 Espoo, Nupuri" },
        ],
        location: { roads: [{ ref: "1" }] },
      },
    },
    {
      // `KELI_1` 4 is wet and salty.
      record: reading("8003", "road.surface_state", "27"),
      expect: { result: category("chemically_wet"), ...at("2026-10-14T23:19:57Z") },
    },
    {
      record: reading("8003", "road.freezing_point", "10"),
      expect: { result: quantity(-4.2, "Cel") },
    },
    {
      // 38.8 g/l.
      record: reading("8003", "road.salt_concentration", "55"),
      expect: { result: quantity(38.8, "kg/m3") },
    },
    {
      record: reading("1174", "road.friction", "186"),
      expect: { result: quantity(0.81, "1"), ...at("2026-10-14T23:22:28Z") },
    },
    {
      record: reading("1030", "weather.visibility"),
      expect: { result: quantity(11466, "m") },
    },
  ],
};
