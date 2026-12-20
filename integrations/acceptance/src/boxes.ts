/** A map box as OpenMapX reads it: west, south, east, north in WGS84 degrees. */
export interface Box {
  west: number;
  south: number;
  east: number;
  north: number;
}

/**
 * A domain's box, with the feeds of `atlas/*.json` that fill it without a
 * credential. Each box stays inside the widest view the domain's search
 * answers at its minimum zoom, or the search answers empty.
 */
interface DomainBox {
  box: Box;
  feeds: readonly string[];
}

/** Central Helsinki: `fi-digitraffic-events` (atlas/roads.json). */
export const ROAD_EVENTS: DomainBox = {
  box: { west: 24.7, south: 60.1, east: 25.2, north: 60.3 },
  feeds: ["fi-digitraffic-events"],
};

/** Uusimaa, around Helsinki; every Finnish feed below covers the whole country. */
const UUSIMAA: Box = { west: 23.5, south: 59.8, east: 26.5, north: 61.2 };

/**
 * The eight site domains OpenMapX's data-source integration lists, keyed by
 * its source id. Parking answers from zoom 12, so its box is one city.
 */
export const SITE_DOMAINS = {
  // atlas/fuel.json: fr-prixcarburants-fuel
  fuel: {
    box: { west: 2.22, south: 48.81, east: 2.47, north: 48.91 },
    feeds: ["fr-prixcarburants-fuel"],
  },
  // atlas/parking.json: ch-bs-basel-parking, polled every five minutes
  parking: {
    box: { west: 7.55, south: 47.52, east: 7.65, north: 47.59 },
    feeds: ["ch-bs-basel-parking"],
  },
  // atlas/charging.json: fi-digitraffic-charging
  "ev-charging": { box: UUSIMAA, feeds: ["fi-digitraffic-charging"] },
  // atlas/cameras.json: fi-digitraffic-cameras
  webcam: { box: UUSIMAA, feeds: ["fi-digitraffic-cameras"] },
  // atlas/roads.json: us-ca-caltrans-d04-signs, the San Francisco Bay Area
  "message-signs": {
    box: { west: -122.6, south: 37.2, east: -121.7, north: 38.1 },
    feeds: ["us-ca-caltrans-d04-signs"],
  },
  // atlas/weather.json: fi-digitraffic-weather
  "road-weather": { box: UUSIMAA, feeds: ["fi-digitraffic-weather"] },
  // atlas/vehicles.json: fi-digitraffic-maintenance
  "road-maintenance": { box: UUSIMAA, feeds: ["fi-digitraffic-maintenance"] },
  // Peace Bridge and Rainbow Bridge. CBSA publishes crossing sites even
  // when a lane is closed, without Granica's same-Warsaw-date requirement.
  "border-crossings": {
    box: { west: -79.2, south: 42.8, east: -78.8, north: 43.2 },
    feeds: ["ca-cbsa-waits"],
  },
} as const satisfies Record<string, DomainBox>;

/**
 * atlas/hazards.json: weather alerts from MeteoAlarm and the US National
 * Weather Service, earthquakes from the USGS. OpenMapX reads both routes for
 * the whole world.
 */
export const HAZARD_FEEDS = ["eu-meteoalarm-alerts", "us-nws-alerts", "usgs-quakes"] as const;

/** Separate locations so a retained report cannot absorb the reinstall claim. */
export const CROWD_REPORT_POINTS = {
  install: { lon: 24.9384, lat: 60.1699 },
  reinstall: { lon: 24.932, lat: 60.176 },
} as const;

/** Every feed the boxes and the hazard routes need. */
export const ACCEPTANCE_FEEDS: readonly string[] = [
  ...ROAD_EVENTS.feeds,
  ...SITE_DOMAINS.webcam.feeds,
  ...SITE_DOMAINS["road-weather"].feeds,
  ...SITE_DOMAINS["road-maintenance"].feeds,
  ...SITE_DOMAINS["ev-charging"].feeds,
  ...SITE_DOMAINS.fuel.feeds,
  ...SITE_DOMAINS["border-crossings"].feeds,
  ...SITE_DOMAINS.parking.feeds,
  ...SITE_DOMAINS["message-signs"].feeds,
  ...HAZARD_FEEDS,
];
