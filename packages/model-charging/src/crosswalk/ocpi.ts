import type { SourceTable, TargetTable } from "@openconditions/model";
import { OCPI_CONNECTOR_CODES } from "../connector-standards.js";

/** OCPI 2.2.1 codes → OpenConditions values, and back for the OCPI-shaped read API. */

export const OCPI_EVSE_STATUSES: SourceTable = {
  AVAILABLE: "available",
  BLOCKED: "blocked",
  CHARGING: "charging",
  INOPERATIVE: "inoperative",
  OUTOFORDER: "out_of_order",
  PLANNED: "planned",
  REMOVED: "removed",
  RESERVED: "reserved",
  UNKNOWN: "unknown",
};

export const OCPI_EVSE_STATUSES_OUT: TargetTable = {
  available: "AVAILABLE",
  blocked: "BLOCKED",
  charging: "CHARGING",
  inoperative: "INOPERATIVE",
  out_of_order: "OUTOFORDER",
  planned: "PLANNED",
  removed: "REMOVED",
  reserved: "RESERVED",
  /** OCPI has no state for a car plugged in but not drawing power. */
  occupied: null,
  unknown: "UNKNOWN",
};

/**
 * Connector standards are OCPI's own list, so the crosswalk is the identity
 * plus OCPI 2.3's SAE_J3400.
 */
export const OCPI_CONNECTOR_STANDARDS: SourceTable = Object.fromEntries(
  [...OCPI_CONNECTOR_CODES, "UNKNOWN"].map((value) => [value, value]),
);

export const OCPI_CONNECTOR_STANDARDS_OUT: TargetTable = {
  ...Object.fromEntries(Object.keys(OCPI_CONNECTOR_STANDARDS).map((v) => [v, v])),
  /** OCPI 2.2.1 predates megawatt charging and has no code for it. */
  MCS: null,
};

/** OCPI tariff-restriction weekday names → the opening-hours day codes. */
export const OCPI_DAYS = {
  MONDAY: "MO",
  TUESDAY: "TU",
  WEDNESDAY: "WE",
  THURSDAY: "TH",
  FRIDAY: "FR",
  SATURDAY: "SA",
  SUNDAY: "SU",
} as const satisfies Record<string, string>;

/** OCPI facilities → the shared amenity vocabulary. */
export const OCPI_FACILITIES: SourceTable = {
  HOTEL: "hotel",
  RESTAURANT: "restaurant",
  CAFE: "cafe",
  MALL: "mall",
  SUPERMARKET: "supermarket",
  SPORT: "sport",
  RECREATION_AREA: "recreation_area",
  NATURE: "nature",
  MUSEUM: "museum",
  BIKE_SHARING: "bike_sharing",
  BUS_STOP: "bus_stop",
  TAXI_STAND: "taxi_stand",
  TRAM_STOP: "tram_stop",
  METRO_STATION: "metro_station",
  TRAIN_STATION: "train_station",
  AIRPORT: "airport",
  PARKING_LOT: "parking",
  CARPOOL_PARKING: "carpool_parking",
  FUEL_STATION: "petrol_station",
  WIFI: "wifi",
};

function facilityTargets(): TargetTable {
  const targets = new Map<string, string>();
  for (const [code, amenity] of Object.entries(OCPI_FACILITIES)) {
    if (amenity === null || targets.has(amenity)) {
      throw new Error(`OCPI facility ${code} needs a unique amenity to emit`);
    }
    targets.set(amenity, code);
  }
  return Object.fromEntries(targets);
}

export const OCPI_FACILITIES_OUT: TargetTable = facilityTargets();

/**
 * OCPI tariff dimensions → the kernel's price component types.
 * `CONGESTION_TIME` is Tesla's, which national feeds republish; OCPI itself
 * does not define it.
 */
export const OCPI_TARIFF_DIMENSIONS: Readonly<Record<string, string>> = {
  CONGESTION_TIME: "congestion_time",
  ENERGY: "energy",
  FLAT: "flat",
  PARKING_TIME: "parking_time",
  TIME: "time",
};

/** OCPI tariff types → the offer's `tariffType`. */
export const OCPI_TARIFF_TYPES: Readonly<Record<string, string>> = {
  AD_HOC_PAYMENT: "ad_hoc",
  PROFILE_CHEAP: "profile_cheap",
  PROFILE_FAST: "profile_fast",
  PROFILE_GREEN: "profile_green",
  REGULAR: "regular",
};

/** OCPI parking types → the site's `details.parkingType`. */
export const OCPI_PARKING_TYPES: Readonly<Record<string, string>> = {
  ALONG_MOTORWAY: "along_motorway",
  PARKING_GARAGE: "parking_garage",
  PARKING_LOT: "parking_lot",
  ON_DRIVEWAY: "on_driveway",
  ON_STREET: "on_street",
  UNDERGROUND_GARAGE: "underground_garage",
};

/**
 * OCPI energy source categories → an energy mix's `source`. OCPI's own
 * categories, generic ones included: `GENERAL_GREEN` is green energy of an
 * unnamed kind, `GENERAL_FOSSIL` fossil energy of one.
 */
export const OCPI_ENERGY_SOURCES: Readonly<Record<string, string>> = {
  NUCLEAR: "nuclear",
  GENERAL_FOSSIL: "general_fossil",
  COAL: "coal",
  GAS: "gas",
  GENERAL_GREEN: "general_green",
  SOLAR: "solar",
  WIND: "wind",
  WATER: "water",
};

/**
 * OCPI image categories → the image categories of a feature or component: a
 * photo of the charger is of the equipment, one of the location of the site,
 * and the network, operator and owner each have a logo of their own.
 */
export const OCPI_IMAGE_CATEGORIES: Readonly<Record<string, string>> = {
  CHARGER: "equipment",
  ENTRANCE: "entrance",
  LOCATION: "site",
  NETWORK: "network_logo",
  OPERATOR: "operator_logo",
  OWNER: "owner_logo",
  OTHER: "other",
};

/** OCPI 2.3.0 environmental impact categories → an energy mix's impact categories. */
export const OCPI_ENERGY_IMPACTS: Readonly<Record<string, string>> = {
  NUCLEAR_WASTE: "nuclear_waste",
  CARBON_DIOXIDE: "carbon_dioxide",
};
