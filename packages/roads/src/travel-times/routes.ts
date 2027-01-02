/**
 * The routes a DATEX II v3 `MeasurementSiteTablePublication` of travel times
 * defines: where each runs, how long its publisher says it is, and which
 * indexed value of which revision is its journey time.
 */
import { flattenString, parseLatLonList } from "@openconditions/datex2";
import type { CARRIAGEWAYS } from "@openconditions/model";
import { createXmlReader, decimal, requireVersion3 } from "./xml.js";

type Carriageway = (typeof CARRIAGEWAYS)[number];

export interface TravelTimeRoute {
  /** The revision a reading must name: an index can change meaning between two. */
  version: string;
  versionTime?: string;
  /** The `physicalQuantity` index that is the journey time. */
  index: string;
  /** The length the publisher states, in metres. */
  lengthM: number;
  /** Longitude and latitude in turn. A national table has over a million vertices, too many for an array each. */
  line: Float64Array;
  name?: string;
  nameLang?: string;
  startCarriageway?: Carriageway;
  endCarriageway?: Carriageway;
}

/** The routes made from floating car data, and what else the same table holds. */
export interface TravelTimeRoutes {
  tableId: string;
  tableVersion: string;
  routes: ReadonlyMap<string, TravelTimeRoute>;
  /**
   * Sites of the table that are no route here: measured another way (loops,
   * number plates), or defined in a way no reading can be placed by. A
   * reading of one does not mean that the table is out of date.
   */
  unread: ReadonlyMap<string, "other_method" | "unusable">;
}

export interface TravelTimeRoutesParser {
  write(chunk: string): void;
  /** The whole table's routes. Throws when the document broke off or holds no such table. */
  close(): TravelTimeRoutes;
}

const CARRIAGEWAY_OF: ReadonlyMap<string, Carriageway> = new Map([
  ["mainCarriageway", "main"],
  ["parallelCarriageway", "parallel"],
  ["connectingCarriageway", "connector"],
  ["entrySlipRoad", "entry"],
  ["exitSlipRoad", "exit"],
  ["slipRoad", "ramp"],
]);

/** The equipment text of routes made from floating car data. */
const FLOATING_CAR_DATA = "fcd";

/**
 * How long each reading holds for: the product is a time per minute, stated by
 * the minute's start. A route of another period is not of this product.
 */
export const PERIOD_SEC = 60;

interface Characteristic {
  index?: string;
  periodSec?: number;
  valueType?: string;
  vehicleType?: string;
}

interface OpenSite {
  id?: string;
  version?: string;
  versionTime?: string;
  equipment?: string;
  name?: string;
  nameLang?: string;
  lengths: string[];
  lines: string[];
  characteristics: Characteristic[];
  start?: Carriageway;
  end?: Carriageway;
}

/** The geometry of a `posList`, or undefined when a value of it is no WGS84 position. */
function lineOf(posList: string): Float64Array | undefined {
  const values = posList.split(/\s+/);
  if (values.some((v) => decimal(v) === undefined)) return undefined;
  const points = parseLatLonList(posList);
  if (points.length < 2 || 2 * points.length !== values.length) return undefined;
  if (points.some(([lon, lat]) => Math.abs(lon) > 180 || Math.abs(lat) > 90)) return undefined;
  return Float64Array.from(points.flat());
}

/** A site as a route, or undefined when its definition leaves open what a reading would mean. */
function routeOf(site: OpenSite): TravelTimeRoute | undefined {
  const [characteristic, ...others] = site.characteristics;
  const [length] = site.lengths;
  const [posList] = site.lines;
  if (
    !site.version ||
    characteristic?.index === undefined ||
    others.length > 0 ||
    characteristic.valueType !== "travelTimeInformation" ||
    characteristic.vehicleType !== "anyVehicle" ||
    characteristic.periodSec !== PERIOD_SEC ||
    site.lengths.length !== 1 ||
    site.lines.length !== 1 ||
    posList === undefined
  )
    return undefined;
  const lengthM = decimal(length);
  const line = lineOf(posList);
  if (lengthM === undefined || !(lengthM > 0) || line === undefined) return undefined;
  return {
    version: site.version,
    ...(site.versionTime !== undefined ? { versionTime: site.versionTime } : {}),
    index: characteristic.index,
    lengthM,
    line,
    ...(site.name ? { name: site.name } : {}),
    ...(site.name && site.nameLang ? { nameLang: site.nameLang } : {}),
    ...(site.start !== undefined ? { startCarriageway: site.start } : {}),
    ...(site.end !== undefined ? { endCarriageway: site.end } : {}),
  };
}

/**
 * Reads the table in chunks and keeps the routes only. Of a linear location
 * the profile describes the head (`supplementaryPositionalDescription`, where
 * the route ends) and the tail (`secondarySupplementaryDescription`, where it
 * starts). It does not say that the line is drawn in travel direction, so the
 * route states none.
 */
export function createTravelTimeRoutesParser(): TravelTimeRoutesParser {
  const routes = new Map<string, TravelTimeRoute>();
  const unread = new Map<string, "other_method" | "unusable">();
  let published = false;
  let table: { id: string; version: string } | undefined;
  let site: OpenSite | undefined;
  let characteristic: Characteristic | undefined;
  let lang: string | undefined;

  const finish = (done: OpenSite) => {
    if (!done.id) return;
    // Two definitions of one id cannot both hold, and nothing says which does.
    const repeated = routes.delete(done.id) || unread.has(done.id);
    if (done.equipment?.toLowerCase() !== FLOATING_CAR_DATA && !repeated) {
      unread.set(done.id, "other_method");
      return;
    }
    const route = repeated ? undefined : routeOf(done);
    if (route === undefined) unread.set(done.id, "unusable");
    else routes.set(done.id, route);
  };

  const publication = {
    type: "MeasurementSiteTablePublication",
    records: new Set(["measurementSite"]),
  };
  const reader = createXmlReader(publication, {
    open(name, attributes, path) {
      if (name === "payload") {
        requireVersion3(attributes);
        published = true;
      } else if (name === "measurementSiteTable") {
        if (!published) throw new Error("travel-time site table: a table outside its publication");
        if (table !== undefined) throw new Error("travel-time site table: more than one table");
        const { id, version } = attributes;
        if (!id || !version) throw new Error("travel-time site table: no id or version");
        table = { id: flattenString(id), version: flattenString(version) };
      } else if (name === "measurementSite") {
        // Flattened: a slice of the input would keep its whole chunk alive with the table.
        const { id, version } = attributes;
        site = {
          ...(id ? { id: flattenString(id) } : {}),
          ...(version ? { version: flattenString(version) } : {}),
          lengths: [],
          lines: [],
          characteristics: [],
        };
      } else if (site === undefined) {
        return;
      } else if (name === "value") {
        lang = attributes["lang"];
      } else if (name === "measurementSpecificCharacteristics" && path.at(-1) !== name) {
        // The outer element of the two carries the index.
        const { index } = attributes;
        characteristic = index ? { index: flattenString(index) } : {};
        site.characteristics.push(characteristic);
      }
    },
    close(name, text, path) {
      if (site === undefined) return;
      switch (name) {
        case "measurementSite":
          finish(site);
          site = undefined;
          characteristic = undefined;
          break;
        case "measurementSiteRecordVersionTime":
          site.versionTime = flattenString(text);
          break;
        case "value":
          if (path.includes("measurementEquipmentTypeUsed")) site.equipment ??= flattenString(text);
          else if (path.includes("measurementSiteName") && site.name === undefined) {
            site.name = flattenString(text);
            if (lang !== undefined) site.nameLang = flattenString(lang);
          }
          break;
        case "period":
          if (characteristic) {
            const periodSec = decimal(text);
            if (periodSec !== undefined) characteristic.periodSec = periodSec;
          }
          break;
        case "specificMeasurementValueType":
          if (characteristic) characteristic.valueType = flattenString(text);
          break;
        case "vehicleType":
          if (characteristic) characteristic.vehicleType = flattenString(text);
          break;
        case "lengthAffected":
          site.lengths.push(flattenString(text));
          break;
        case "posList":
          site.lines.push(text);
          break;
        case "carriageway": {
          const kind = CARRIAGEWAY_OF.get(text);
          if (kind === undefined) break;
          if (path.includes("secondarySupplementaryDescription")) site.start = kind;
          else if (path.includes("supplementaryPositionalDescription")) site.end = kind;
          break;
        }
      }
    },
  });

  return {
    write: reader.write,
    close() {
      reader.end();
      if (table === undefined) throw new Error("travel-time site table: no measurementSiteTable");
      let unusable = 0;
      for (const why of unread.values()) if (why === "unusable") unusable++;
      // A changed layout, not that many mistakes: the routes it hides are not gone.
      if (routes.size === 0 || unusable > routes.size)
        throw new Error(
          `travel-time site table: ${routes.size} usable routes, ${unusable} not understood`,
        );
      return { tableId: table.id, tableVersion: table.version, routes, unread };
    },
  };
}

/** A whole table held in memory, read as the streaming reader reads it. */
export function parseTravelTimeRoutes(input: string | Buffer): TravelTimeRoutes {
  const parser = createTravelTimeRoutesParser();
  parser.write(input.toString("utf8"));
  return parser.close();
}
