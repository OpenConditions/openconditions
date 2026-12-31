import type { AuxiliaryDescriptor } from "@openconditions/ingest-framework/importer";
import { isOsmWay, type OsmWay } from "@openconditions/road-network";
import { z } from "zod";

/**
 * What the roads importers read beside the feeds: the map the segment graph
 * is built from, the free-flow speeds of the Finnish stations and the
 * registries that list feeds.
 */

const GIB = 1024 ** 3;

const osmWay = z.custom<OsmWay>(isOsmWay, "an OpenStreetMap way is expected");

/** The roads of an Overpass `out geom` answer. */
export const OSM_OVERPASS_WAYS: AuxiliaryDescriptor<OsmWay> = {
  id: "osm-overpass-ways",
  family: "osm",
  item: osmWay,
};

/** The roads osmium exported from an extract as a GeoJSON sequence with typed ids. */
export const OSM_EXTRACT_WAYS: AuxiliaryDescriptor<OsmWay> = {
  id: "osm-extract-ways",
  family: "osm",
  item: osmWay,
  // A country's export is past what a feed may send, and is read line by line.
  limits: { inputBytes: 4 * GIB, decodedBytes: 4 * GIB, outputBytes: 4 * GIB },
};

/** The speed limit of the one way of an Overpass `out tags` answer; none when it states no number. */
export const OSM_OVERPASS_MAXSPEED: AuxiliaryDescriptor<{ kph: number }> = {
  id: "osm-overpass-maxspeed",
  family: "osm",
  item: z.strictObject({ kph: z.number().positive() }),
};

/** Where the nightly free-flow refresh asks for one station's sensor constants. */
export const FINTRAFFIC_SENSOR_CONSTANTS_URL =
  "https://tie.digitraffic.fi/api/tms/v1/stations/{station}/sensor-constants";

/** The stations of the Fintraffic TMS registry, by the number their constants are asked for with. */
export const FINTRAFFIC_STATIONS: AuxiliaryDescriptor<{ station: string }> = {
  id: "fintraffic-stations",
  family: "sensors",
  item: z.strictObject({ station: z.string().regex(/^\d{1,12}$/) }),
};

/** One station's free-flow speed in each direction, as its constants give it for the day of `on`. */
export const FINTRAFFIC_FREE_FLOW: AuxiliaryDescriptor<{
  direction: "1" | "2";
  freeFlowKph: number;
}> = {
  id: "fintraffic-free-flow",
  family: "sensors",
  arguments: { on: { type: "instant" } },
  item: z.strictObject({ direction: z.enum(["1", "2"]), freeFlowKph: z.number().positive() }),
};

export interface AutobahnRoad {
  road: string;
}

/** The roads the Autobahn API has services for. */
export const AUTOBAHN_INDEX: AuxiliaryDescriptor<AutobahnRoad> = {
  id: "autobahn-index",
  family: "registries",
  item: z.strictObject({ road: z.string().min(1).max(32) }),
};

export interface WzdxListing {
  url: string;
  name: string;
  state: string;
  organization: string;
}

/** The work zone feeds the US registry lists in a version and format there is a reader for. */
export const WZDX_REGISTRY: AuxiliaryDescriptor<WzdxListing> = {
  id: "wzdx-registry",
  family: "registries",
  item: z.strictObject({
    url: z.url({ protocol: /^https?$/ }),
    name: z.string(),
    state: z.string(),
    organization: z.string(),
  }),
};

/** Every auxiliary operation of the roads domain. */
export const ROADS_AUXILIARY = [
  OSM_OVERPASS_WAYS,
  OSM_EXTRACT_WAYS,
  OSM_OVERPASS_MAXSPEED,
  FINTRAFFIC_STATIONS,
  FINTRAFFIC_FREE_FLOW,
  AUTOBAHN_INDEX,
  WZDX_REGISTRY,
] as const;
