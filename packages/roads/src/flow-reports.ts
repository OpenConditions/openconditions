/** What the sites of a flow format report. */
export interface FlowReport {
  /** The properties its sites report. */
  properties: readonly string[];
  /** Its sites have channels: lanes, detectors or vehicle classes with readings of their own. */
  channels?: true;
  /** Every site is a point of a road. */
  places?: "points";
}

const SPEED = "traffic.speed";
const VOLUME = "traffic.volume";
const OCCUPANCY = "traffic.occupancy";
const LOS = "traffic.los";

/** Every flow format and what its sites can report. */
export const FLOW_REPORTS: Readonly<Record<string, FlowReport>> = {
  "datex2-measured": { properties: [SPEED, VOLUME, OCCUPANCY, LOS], channels: true },
  "datex2-elaborated": { properties: [SPEED, VOLUME, LOS], channels: true },
  "digitraffic-traffic-measurement": { properties: [SPEED, LOS] },
  "fintraffic-tms": { properties: [SPEED, VOLUME], places: "points" },
  webtris: { properties: [SPEED, VOLUME], places: "points" },
  "nyc-dot": { properties: [SPEED] },
  ohgo: { properties: [SPEED], places: "points" },
  "trafikverket-flow": { properties: [SPEED, VOLUME], places: "points" },
  "lta-speedbands": { properties: [SPEED] },
  "geojson-flow": { properties: [SPEED, LOS] },
  "bcn-trams": { properties: [LOS] },
  bonn: { properties: [SPEED, LOS] },
  informo: { properties: [VOLUME, OCCUPANCY, LOS], places: "points" },
  fdt: { properties: [SPEED, VOLUME], places: "points" },
  "hk-td": { properties: [SPEED, VOLUME, OCCUPANCY], channels: true, places: "points" },
  miv: {
    properties: [SPEED, VOLUME, OCCUPANCY, "traffic.vehicle_class_speed"],
    places: "points",
  },
};
