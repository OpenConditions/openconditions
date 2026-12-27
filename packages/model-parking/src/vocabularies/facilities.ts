import { DATEX2_V2_PARKING } from "./datex2.js";

/**
 * The facility lists the amenity vocabulary is mapped from: DATEX II v2.3
 * `ServiceFacilityTypeEnum` and v3.7 `fac:FacilityTypeEnum`.
 */
export const DATEX2_FACILITIES = {
  version: "2.3+3.7",
  serviceFacilityTypes: [...DATEX2_V2_PARKING.serviceFacilityTypes],
  facilityTypes: [
    "airport",
    "carPark",
    "carRentalStation",
    "electricChargingStation",
    "energyInfrastructureSite",
    "lorryParkingSite",
    "parkingSite",
    "petrolStation",
    "publicTransportDepot",
    "publicTransportHub",
    "shoppingCentre",
    "trainStation",
    "other",
    "_extended",
  ],
} as const;
