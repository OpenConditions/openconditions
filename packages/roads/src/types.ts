import type { AccessMode } from "@openconditions/model";
import type { LaneNumbering, SpeedUnit, TimePosition } from "./feed-schema.js";
import type { GeoJsonMapping } from "./model.js";

/**
 * Field mapping for the generic GeoJSON flow parser. Drives one parser across
 * every `FeatureCollection` traffic feed (OpenDataSoft exports for Rennes /
 * Bordeaux, Azure-APIM GeoJSON for Victoria, …) whose features carry a
 * per-segment average speed and/or a categorical traffic status in flat
 * `properties`. Only `idField` is required; a feed supplies whichever of the
 * value fields it publishes.
 */
export interface GeojsonFlowMapping {
  /** Stable per-record id, e.g. "predefinedlocationreference" or "ident". */
  idField: string;
  /** Average vehicle speed in km/h, when the feed measures one. */
  speedField?: string;
  /** Native free-flow / posted-max speed in km/h, when present. */
  freeFlowField?: string;
  /** Categorical traffic-status field (e.g. "trafficstatus", "etat"). */
  statusField?: string;
  /**
   * Maps raw status values to a canonical DATEX status token
   * (freeFlow | heavy | slowTraffic | congested | queuing | stationary | blocked).
   * Omit when the feed already emits DATEX tokens (e.g. Rennes "freeFlow").
   */
  statusMap?: Record<string, string>;
  /** The reading timestamp field, when the feed carries one per record. */
  updatedField?: string;
}

/**
 * Minimal descriptor for the data source a parser needs at call time.
 * Subset of the full roads feed; keeps parsers decoupled from the ingest layer.
 */
export interface SourceDescriptor {
  id: string;
  attribution: string;
  /** Upper-case ISO 3166-1 alpha-2; absent for a feed of the `eu` or `global` region. */
  country?: string;
  license: string;
  licenseUrl?: string;
  /** Whether the source is polled whole (`bulk`, the default) or queried per consumer (`on_demand`). */
  accessMode?: AccessMode;
  /** How the source numbers lanes, when it numbers them from the left. */
  laneNumbering?: LaneNumbering;
  /** Where in its period a DATEX `measurementTimeDefault` without a `timeMeaning` lies; the end when absent. */
  measurementTimePosition?: TimePosition;
  /** Source-native keys a record may keep in `extras`. */
  extrasAllow?: string[];
  /** Field mapping for the generic GeoJSON parser (only set for geojson feeds). */
  geojson?: GeoJsonMapping;
  /** Field mapping for the GeoJSON flow parser (only set for geojson-flow feeds). */
  flowMap?: GeojsonFlowMapping;
  /**
   * The DATEX feed publishes GML `posList` coordinates in "lon lat" order rather
   * than the WGS84/DATEX "lat lon" default (e.g. Trafikverket). Only affects
   * `posList`/`pos`; elements with explicit latitude/longitude leaves are
   * unaffected.
   */
  posListLonLat?: boolean;
  /** Trafikverket Situation deviation `MessageType`s another feed carries; they are dropped. */
  excludeMessageTypes?: string[];
  /**
   * CRS of the feed's coordinates, for publishers using a projected grid that
   * declare no `srsName` in the payload. Without it the raw grid values are
   * indistinguishable from degrees until they have already been stored.
   */
  srsName?: string;
  /** The IANA zone the publisher writes its times without an offset in; UTC without one. */
  timeZone?: string;
  /** The publisher marks its local times UTC (`09:00:00Z` for 09:00 in `timeZone`). */
  localTimesMarkedUtc?: boolean;
  /** The unit the publisher writes the speeds its format states no unit for in. */
  speedUnit?: SpeedUnit;
}
