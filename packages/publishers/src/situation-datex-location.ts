import type { DirectionRef, Effect } from "@openconditions/model";
import type { ProjectionDiagnostics } from "./export-diagnostics.js";
import { type DatexRec, datexString, roadName } from "./situation-datex-xml.js";

/**
 * A coordinate as a plain decimal. A `posList` takes no exponent, which
 * JavaScript writes for a number closer to zero than 1e-6, so such a
 * coordinate is written out in full.
 */
function decimal(n: number): string {
  const abs = Math.abs(n);
  if (abs === 0 || abs >= 1e-6) return String(n === 0 ? 0 : n);
  const digits = abs.toFixed(20).replace(/\.?0+$/, "");
  return n < 0 && digits !== "0" ? `-${digits}` : digits;
}

/** GML coordinates as DATEX writes them: latitude before longitude. */
export const posList = (coordinates: readonly [number, number][]): string =>
  coordinates.map(([lon, lat]) => `${decimal(lat)} ${decimal(lon)}`).join(" ");

/** First coordinate of any geometry, as [lon, lat]. */
function representativePoint(geometry: unknown): [number, number] | null {
  const g = geometry as { type?: string; coordinates?: unknown; geometries?: unknown[] } | null;
  if (g?.type === "GeometryCollection") {
    for (const part of g.geometries ?? []) {
      const found = representativePoint(part);
      if (found) return found;
    }
    return null;
  }
  let c: unknown = g?.coordinates;
  while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  return Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number"
    ? [c[0], c[1]]
    : null;
}

type AlertC = { country: string; table: number; version?: string; code: number } & DatexRec;

/**
 * An Alert-C table number and version as the reader takes them back. A table
 * published with its edition ("6.13" version "A", NDW) is kept as table 6 of
 * version "6.13.A", so that version splits back into the two; any other
 * version is the table's own.
 */
function alertCTable(tmc: AlertC & { version: string }): { table: string; version: string } {
  const [, table, version] = /^(\d+\.\d+)\.(.+)$/.exec(tmc.version) ?? [];
  return table !== undefined && version !== undefined && Math.trunc(Number(table)) === tmc.table
    ? { table, version }
    : { table: String(tmc.table), version: tmc.version };
}

/** The TMC direction bit as DATEX `alertCDirectionCoded`. */
const CODED_DIRECTION = ["positive", "negative"] as const;

/**
 * The location's Alert-C reference, when DATEX can state it: a point on a
 * point location, a primary and secondary location on a linear one, of a
 * named table edition, with the direction along the table's axis an Alert-C
 * reference must state (its own, else the place's Alert-C direction), and,
 * by method 4, the whole metres each lies from its location. An extent, a
 * second location on a point or none on a line say what the reference cannot,
 * and so does a place of several directions, of which it would state one.
 */
function alertCOf(location: DatexRec, linear: boolean): DatexRec | undefined {
  const tmc = location["tmc"] as AlertC | undefined;
  if (tmc?.version === undefined || tmc["extent"] !== undefined) return undefined;
  const place = location["direction"] as DirectionRef | undefined;
  if (place?.basis === "alert_c" && place.value === "unknown") return undefined;
  const coded =
    typeof tmc["direction"] === "number"
      ? CODED_DIRECTION[tmc["direction"]]
      : place?.basis === "alert_c" && (place.value === "positive" || place.value === "negative")
        ? place.value
        : undefined;
  const secondary = tmc["secondary"] as number | undefined;
  if (coded === undefined || linear !== (secondary !== undefined)) return undefined;
  const offsets = [tmc["primaryOffsetM"], ...(linear ? [tmc["secondaryOffsetM"]] : [])];
  const method = tmc["method"] ?? (offsets.some((o) => o !== undefined) ? 4 : 2);
  if (method === 4 && !offsets.every((o) => Number.isSafeInteger(o))) return undefined;
  if (method === 2 && offsets.some((o) => o !== undefined)) return undefined;
  const { table, version } = alertCTable(tmc as AlertC & { version: string });
  const at = (code: number, offset: unknown) => ({
    "loc:alertCLocation": { "loc:specificLocation": code },
    ...(method === 4 ? { "loc:offsetDistance": { "loc:offsetDistance": offset } } : {}),
  });
  return {
    "@_xsi:type": `loc:AlertCMethod${method}${linear ? "Linear" : "Point"}`,
    "loc:alertCLocationCountryCode": tmc.country,
    "loc:alertCLocationTableNumber": table,
    "loc:alertCLocationTableVersion": version,
    "loc:alertCDirection": {
      "loc:alertCDirectionCoded": coded,
      "loc:alertCAffectedDirection": tmc["affectedDirection"] ?? "unknown",
    },
    [`loc:alertCMethod${method}PrimaryPointLocation`]: at(tmc.code, tmc["primaryOffsetM"]),
    ...(linear
      ? {
          [`loc:alertCMethod${method}SecondaryPointLocation`]: at(
            secondary as number,
            tmc["secondaryOffsetM"],
          ),
        }
      : {}),
  };
}

/** Whether DATEX states a place a location table gave as the table reference it came from. */
export function datexStatesTablePlace(location: DatexRec | undefined): boolean {
  return location?.["geometryOrigin"] === "tmc_table" && alertCOf(location, false) !== undefined;
}

const isLine = (location: DatexRec) =>
  (location["geometry"] as { type?: string } | undefined)?.type === "LineString";

/**
 * The Alert-C point of a line without a linear reference, written after the
 * line as the publishers who place a line by a point code write them. The
 * itinerary that holds both is no location of its own, so it has no external
 * codes.
 */
function alertCPointOnLine(location: DatexRec): DatexRec | undefined {
  const external = (location["external"] as unknown[] | undefined) ?? [];
  return isLine(location) && external.length === 0 && alertCOf(location, true) === undefined
    ? alertCOf(location, false)
    : undefined;
}

/**
 * Whether the DATEX location of a place states its direction: that of its
 * Alert-C reference, or a point's bearing.
 */
export function statesDirection(location: DatexRec): boolean {
  const direction = location["direction"] as DirectionRef | undefined;
  const line = isLine(location);
  return direction?.basis === "alert_c"
    ? (alertCOf(location, line) ?? alertCPointOnLine(location)) !== undefined
    : direction?.basis === "bearing" &&
        direction.bearingDeg !== undefined &&
        !line &&
        representativePoint(location["geometry"]) !== null;
}

/**
 * A place as a DATEX location: a line as a linear location of its GML
 * coordinates, a place a location table gave as its Alert-C point alone (the
 * reader looks it up again), anything else as a point at its first
 * coordinate, with its bearing and its Alert-C point where it has them.
 * External location codes, the lanes of the carriageway (`lanesTotal`) and
 * the roads travel with it.
 */
export function buildLocation(
  location: DatexRec,
  diagnostics: ProjectionDiagnostics,
  path: string,
  effect?: Effect,
  directionPath = path,
  lanesTotal?: number,
): DatexRec {
  const geometry = location["geometry"] as { type?: string; coordinates?: unknown } | undefined;
  const line =
    geometry?.type === "LineString" ? (geometry.coordinates as [number, number][]) : undefined;
  const alertC = alertCOf(location, line !== undefined);
  const direction = location["direction"] as DirectionRef | undefined;
  const loc: DatexRec = {
    "@_xsi:type": line
      ? alertC
        ? "loc:SingleRoadLinearLocation"
        : "loc:LinearLocation"
      : "loc:PointLocation",
  };
  const external = (location["external"] as { system: string; code: string }[] | undefined) ?? [];
  if (external.length > 0) {
    loc["loc:externalReferencing"] = external.map((e) => ({
      "loc:externalLocationCode": e.code,
      "loc:externalReferencingSystem": e.system,
    }));
  }
  const roads = ((location["roads"] as DatexRec[] | undefined) ?? []).flatMap((road, i) => {
    const info: DatexRec = {};
    const name = roadName(road)?.text;
    if (name) {
      info["loc:roadName"] = datexString(
        name,
        diagnostics,
        `${path}/roads/${i}/name/0/text`,
        effect,
      );
    }
    if (typeof road["ref"] === "string") {
      info["loc:roadNumber"] = datexString(
        road["ref"],
        diagnostics,
        `${path}/roads/${i}/ref`,
        effect,
      );
    }
    return Object.keys(info).length > 0 ? [info] : [];
  });
  const supplementary: DatexRec = {
    ...(lanesTotal !== undefined
      ? {
          "loc:carriageway": {
            "loc:carriageway": "unspecifiedCarriageway",
            "loc:originalNumberOfLanes": lanesTotal,
          },
        }
      : {}),
    ...(roads.length > 0 ? { "loc:roadInformation": roads } : {}),
  };
  if (Object.keys(supplementary).length > 0) {
    loc["loc:supplementaryPositionalDescription"] = supplementary;
  }
  if (line) {
    loc["loc:gmlLineString"] = { "loc:posList": posList(line) };
  } else if (!(alertC && location["geometryOrigin"] === "tmc_table")) {
    const pt = representativePoint(geometry);
    if (pt) {
      if (geometry?.type !== "Point")
        diagnostics.emit(
          "geometry_to_point",
          "field",
          "reduced",
          `${path}/geometry`,
          "DATEX exports this geometry as its first representative coordinate only.",
          effect,
        );
      // DATEX states a bearing in whole degrees, 0 to 359.
      const stated = direction?.basis === "bearing" ? direction.bearingDeg : undefined;
      const bearingDeg =
        stated === undefined ? undefined : ((Math.round(stated) % 360) + 360) % 360;
      if (stated !== undefined && bearingDeg !== stated)
        diagnostics.emit(
          "field_precision_reduced",
          "field",
          "reduced",
          `${directionPath}/direction/bearingDeg`,
          "DATEX states a bearing in whole degrees from 0 to 359; it is rounded.",
          effect,
        );
      loc["loc:pointByCoordinates"] = {
        ...(bearingDeg !== undefined ? { "loc:bearing": bearingDeg } : {}),
        "loc:pointCoordinates": { "loc:latitude": pt[1], "loc:longitude": pt[0] },
      };
    }
  }
  const pointOnLine = alertCPointOnLine(location);
  let reference: DatexRec = loc;
  if (alertC) loc[line ? "loc:alertCLinear" : "loc:alertCPoint"] = alertC;
  else if (pointOnLine)
    reference = {
      "@_xsi:type": "loc:ItineraryByIndexedLocations",
      "loc:locationContainedInItinerary": [
        { "@_index": 0, "loc:location": loc },
        {
          "@_index": 1,
          "loc:location": { "@_xsi:type": "loc:PointLocation", "loc:alertCPoint": pointOnLine },
        },
      ],
    };
  else if (location["tmc"] !== undefined)
    diagnostics.emit(
      "field_not_exported",
      "field",
      "omitted",
      `${path}/tmc`,
      "An Alert-C reference needs its table edition, a direction along the table's axis, a second location on a line and none on a point, whole-metre offsets for method 4, and no extent.",
      effect,
    );
  if (direction !== undefined && !statesDirection(location))
    diagnostics.emit(
      "direction_not_exported",
      "field",
      "omitted",
      `${directionPath}/direction`,
      "DATEX states a location's direction as a point's bearing or an Alert-C direction; this location has neither.",
      effect,
    );
  return reference;
}

/**
 * The place an effect holds at when it is not its situation's: its own
 * geometry with the situation's road references.
 */
export function ownPlace(situation: DatexRec, effect: Effect): DatexRec | undefined {
  const own = effect.location as DatexRec | undefined;
  if (own?.["geometry"] == null) return undefined;
  return { ...(situation["location"] as DatexRec), ...own };
}
