import {
  type DomainDescriptor,
  defineDomain,
  type SlotDescriptor,
} from "@openconditions/ingest-framework/importer";
import { weatherFeedShape } from "./feed-schema.js";
import { DIGITRAFFIC_SENSORS } from "./formats/digitraffic-sensors.js";
import { DWD_PROPERTIES, DWD_ROLES } from "./formats/dwd-products.js";
import { ECCC_MEASUREMENTS } from "./formats/eccc-measurements.js";
import { FMI_PARAMETERS } from "./formats/fmi-parameters.js";
import { SMHI_PARAMETERS } from "./formats/smhi-parameters.js";

/** What a weather feed publishes: weather stations and what they measure now. */
export const WEATHER_PRODUCTS = ["weather"] as const;

/** A station list and the stations' latest values, which poll on their own between the lists. */
const LIVE_STATIONS: SlotDescriptor["roles"] = {
  sites: { required: true },
  status: { required: true, status: true },
};

/**
 * The weather domain: road weather and meteorological stations, the sensor
 * channels each has, and their current weather and road-surface readings.
 * The records are the model's weather kinds and properties.
 */
export const weatherDomain: DomainDescriptor = defineDomain({
  id: "weather",
  products: WEATHER_PRODUCTS,
  feedShape: weatherFeedShape,
  slots: [
    {
      id: "fmi-weather",
      family: "fmi",
      transactionalRoles: true,
      kind: "features",
      products: WEATHER_PRODUCTS,
      produces: {
        kinds: ["weather_station", "sensor_channel"],
        properties: FMI_PARAMETERS.map((p) => p.property),
      },
      modes: ["full", "status"],
      roles: LIVE_STATIONS,
    },
    {
      id: "eccc-swob",
      family: "eccc",
      atomicCandidate: true,
      kind: "features",
      products: WEATHER_PRODUCTS,
      produces: {
        kinds: ["weather_station"],
        properties: ECCC_MEASUREMENTS.map((s) => s.property),
      },
      modes: ["full", "status"],
      roles: LIVE_STATIONS,
    },
    {
      id: "dwd-cdc-10min",
      family: "dwd",
      kind: "features",
      products: WEATHER_PRODUCTS,
      produces: { kinds: ["weather_station", "sensor_channel"], properties: DWD_PROPERTIES },
      modes: ["full"],
      // A directory listing is no census: a station it lacks has not ended, but
      // what is stored of one needs metadata that still covers it.
      completeness: { absence: "kept", readings: "covered", end: "unmarked" },
      retention: { acquisition: "disk" },
      roles: Object.fromEntries(
        DWD_ROLES.flatMap((role) => [
          [`${role}_stations`, { required: true }],
          [`${role}_listing`, { required: true }],
          [role, { required: true }],
        ]),
      ),
    },
    {
      id: "smhi-metobs",
      family: "smhi",
      coherent: true,
      pacing: "cache-lifetime",
      kind: "features",
      products: WEATHER_PRODUCTS,
      produces: {
        kinds: ["weather_station", "sensor_channel"],
        properties: SMHI_PARAMETERS.map((p) => p.property),
      },
      modes: ["full", "status"],
      roles: LIVE_STATIONS,
    },
    {
      id: "digitraffic-weather",
      family: "digitraffic",
      kind: "features",
      products: WEATHER_PRODUCTS,
      produces: {
        kinds: ["weather_station", "sensor_channel"],
        properties: [...new Set(DIGITRAFFIC_SENSORS.map((s) => s.property)), "device.status"],
      },
      modes: ["full", "status"],
      // The station list, each station's details, and every station's latest
      // values, which poll on their own between the daily lists.
      roles: {
        sites: { required: true },
        details: { required: false },
        status: { required: false, status: true },
      },
    },
  ],
});
