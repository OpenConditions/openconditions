import {
  displayCoordinates,
  elementType,
  getXmlAttribute,
  getXmlChild,
  getXmlChildText,
  isXmlObject,
  parseLatLonList,
  type Reprojector,
  stripXmlNamespace,
  unnamedCoordinateLists,
  type XmlObject,
  xmlNodeToArray,
  xmlText,
} from "@openconditions/datex2";
import { isPlausibleWgs84 } from "@openconditions/ingest-framework";
import type { Geometry } from "geojson";
import type { RoadEvent } from "./model.js";

/**
 * DATEX types whose coordinate members describe a path in source order.
 * `LinearByCoordinates` is intentionally excluded here: its `start` and
 * `end` members describe endpoints, while indexed `intermediate` members
 * promote the collection to an ordered polyline in the geometry walker.
 */
function isLinearPathType(type: string): boolean {
  return type === "Linear" || type.endsWith("LinearLocation");
}

/**
 * Resolve a situationRecord's geometry by walking its location subtree for any
 * coordinate-bearing element — DATEX nests these at varying depths and shapes:
 *  - `pointByCoordinates > pointCoordinates` (latitude/longitude) → Point
 *  - GML `gmlPoint > pos` → Point; `gmlLineString > posList` → LineString
 *  - `ItineraryByIndexedLocations` / `locationContainedInItinerary` → ordered
 *    locations, each with its own GML or point coordinates
 * Multiple lines → MultiLineString. Explicitly ordered point itineraries,
 * point members of declared linear locations, and LinearByCoordinates members
 * with indexed intermediates become LineString; endpoint-only
 * LinearByCoordinates and generic point collections remain MultiPoint because
 * they may be endpoints rather than a traversable path. Records with no
 * coordinate geometry (Alert-C/TMC only) return null (decoded in Phase 2).
 */
export function resolveGeometry(
  rec: XmlObject,
  reproject?: Reprojector | null,
  lonFirst = false,
): Geometry | null {
  return resolveGeometryFrom(
    getXmlChild(rec, "locationReference") ?? getXmlChild(rec, "groupOfLocations"),
    reproject,
    lonFirst,
  );
}

/** Walk a location subtree (locationReference, groupOfLocations, alternativeRoute,
 * …) for any coordinate-bearing element and assemble a GeoJSON geometry. */
export function resolveGeometryFrom(
  locRef: XmlObject | undefined,
  reproject?: Reprojector | null,
  lonFirst = false,
): Geometry | null {
  if (!locRef) return null;

  const lines: [number, number][][] = [];
  const points: [number, number][] = [];
  const linearPathPoints: [number, number][] = [];
  const linearByCoordinatesPoints: Array<{
    point: [number, number];
    order: number;
    sequence: number;
  }> = [];
  const indexedItineraryPoints: Array<{ index: number; point: [number, number] }> = [];
  let hasOrderedItinerary = elementType(locRef) === "ItineraryByIndexedLocations";
  let hasLinearPath = isLinearPathType(elementType(locRef));
  let hasLinearByCoordinatesIntermediate = false;
  let linearByCoordinatesSequence = 0;

  const addLinearByCoordinatesPoint = (point: [number, number], order?: number): void => {
    linearByCoordinatesPoints.push({
      point,
      order: order ?? linearByCoordinatesSequence,
      sequence: linearByCoordinatesSequence++,
    });
  };

  const visit = (
    node: unknown,
    itineraryIndex?: number,
    linearPathContext = false,
    linearByCoordinatesContext = false,
    linearByCoordinatesOrder?: number,
  ): void => {
    if (Array.isArray(node)) {
      node.forEach((child) => {
        visit(
          child,
          itineraryIndex,
          linearPathContext,
          linearByCoordinatesContext,
          linearByCoordinatesOrder,
        );
      });
      return;
    }
    if (!isXmlObject(node)) return;
    const nodeType = elementType(node);
    const inLinearByCoordinates = linearByCoordinatesContext || nodeType === "LinearByCoordinates";
    const inLinearPath =
      !inLinearByCoordinates && (linearPathContext || isLinearPathType(nodeType));
    if (inLinearPath) hasLinearPath = true;
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith("@_")) continue;
      const childName = stripXmlNamespace(key);
      if (childName === "locationContainedInItinerary") {
        hasOrderedItinerary = true;
        xmlNodeToArray(value)
          .filter(isXmlObject)
          .forEach((entry, entryPosition) => {
            const rawIndex = getXmlAttribute(entry, "index") ?? getXmlChildText(entry, "index");
            const parsedIndex = rawIndex === undefined ? entryPosition : Number(rawIndex);
            visit(
              entry,
              Number.isFinite(parsedIndex) ? parsedIndex : entryPosition,
              inLinearPath,
              inLinearByCoordinates,
              linearByCoordinatesOrder,
            );
          });
        continue;
      }
      if (childName === "linearByCoordinates") {
        visit(value, itineraryIndex, false, true);
        continue;
      }
      switch (childName) {
        case "posList":
          for (const node of xmlNodeToArray(value)) {
            const coords = parseLatLonList(xmlText(node), reproject, lonFirst);
            if (coords.length >= 2) {
              lines.push(coords);
            } else {
              const first = coords[0];
              if (coords.length === 1 && first !== undefined) {
                points.push(first);
                if (inLinearByCoordinates) {
                  addLinearByCoordinatesPoint(first, linearByCoordinatesOrder);
                }
                if (inLinearPath) linearPathPoints.push(first);
                if (itineraryIndex !== undefined) {
                  indexedItineraryPoints.push({ index: itineraryIndex, point: first });
                }
              }
            }
          }
          break;
        case "pos":
          for (const node of xmlNodeToArray(value)) {
            const coords = parseLatLonList(xmlText(node), reproject, lonFirst);
            const first = coords[0];
            if (first !== undefined) {
              points.push(first);
              if (inLinearByCoordinates) {
                addLinearByCoordinatesPoint(first, linearByCoordinatesOrder);
              }
              if (inLinearPath) linearPathPoints.push(first);
              if (itineraryIndex !== undefined) {
                indexedItineraryPoints.push({ index: itineraryIndex, point: first });
              }
            }
          }
          break;
        // `pointCoordinates` (DATEX v2/v3) and `coordinatesForDisplay`
        // (Trafikverket's representative point) both carry explicit
        // latitude/longitude child leaves — no axis-order ambiguity.
        case "pointCoordinates":
        case "coordinatesForDisplay":
          for (const node of xmlNodeToArray(value)) {
            const lat = Number(getXmlChildText(node, "latitude"));
            const lon = Number(getXmlChildText(node, "longitude"));
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
            // Projected feeds (e.g. Flanders) carry grid easting/northing in the
            // longitude/latitude fields; reproject. WGS84 feeds pass through.
            const point = reproject ? reproject([lon, lat]) : ([lon, lat] as [number, number]);
            points.push(point);
            if (inLinearByCoordinates) {
              addLinearByCoordinatesPoint(point, linearByCoordinatesOrder);
            }
            if (inLinearPath) linearPathPoints.push(point);
            if (itineraryIndex !== undefined) {
              indexedItineraryPoints.push({ index: itineraryIndex, point });
            }
          }
          break;
        case "intermediate":
          for (const node of xmlNodeToArray(value)) {
            if (!inLinearByCoordinates) {
              visit(node, itineraryIndex, inLinearPath, false);
              continue;
            }
            hasLinearByCoordinatesIntermediate = true;
            const rawIndex = getXmlAttribute(node, "index") ?? getXmlChildText(node, "index");
            const parsedIndex = rawIndex === undefined ? 0 : Number(rawIndex);
            visit(
              node,
              itineraryIndex,
              false,
              true,
              Number.isFinite(parsedIndex) ? parsedIndex : 0,
            );
          }
          break;
        // A v2 `linearByCoordinates` puts latitude/longitude *directly* under
        // `start`/`end`, where v3 nests a `pointCoordinates` (handled above).
        // Without this a record whose only geometry is its two endpoints —
        // no intermediate points, no GML — resolves to nothing and is dropped.
        case "start":
        case "end": {
          const endpointOrder =
            childName === "start" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
          for (const node of xmlNodeToArray(value)) {
            const lat = Number(getXmlChildText(node, "latitude"));
            const lon = Number(getXmlChildText(node, "longitude"));
            if (Number.isFinite(lat) && Number.isFinite(lon)) {
              const point = reproject ? reproject([lon, lat]) : ([lon, lat] as [number, number]);
              points.push(point);
              if (inLinearByCoordinates) {
                addLinearByCoordinatesPoint(point, linearByCoordinatesOrder ?? endpointOrder);
              }
              if (inLinearPath) linearPathPoints.push(point);
              if (itineraryIndex !== undefined) {
                indexedItineraryPoints.push({ index: itineraryIndex, point });
              }
            } else {
              // `start`/`end` also name non-coordinate things in DATEX; anything
              // that is not a coordinate pair keeps being walked as before.
              visit(
                node,
                itineraryIndex,
                inLinearPath,
                inLinearByCoordinates,
                linearByCoordinatesOrder ?? endpointOrder,
              );
            }
          }
          break;
        }
        default:
          visit(
            value,
            itineraryIndex,
            inLinearPath,
            inLinearByCoordinates,
            linearByCoordinatesOrder,
          );
      }
    }
  };
  visit(locRef);

  if (lines.length === 0 && points.length === 0) {
    // Last resorts, in order of how much they say. A coordinate list under an
    // unnamed element is still a real extent (Hamburg); a lone display point is
    // only a label position (Hessen, Schleswig-Holstein). Both run only when
    // nothing better was found, so neither can override real geometry.
    for (const coords of unnamedCoordinateLists(locRef, reproject, lonFirst)) lines.push(coords);
  }
  if (lines.length === 0 && points.length === 0) {
    for (const p of displayCoordinates(locRef, reproject)) points.push(p);
  }

  // A feed publishing a projected grid it never declared looks identical to one
  // publishing degrees until the numbers land in the database, where nothing can
  // recover them. Dropping the record makes that visible in the skip count
  // instead of placing it thousands of kilometres away.
  const usableLines = lines.filter((l) => l.every(isPlausibleWgs84));
  const usablePoints = points.filter(isPlausibleWgs84);

  const singleLine = usableLines.length === 1 ? usableLines[0] : undefined;
  if (singleLine !== undefined) return { type: "LineString", coordinates: singleLine };
  if (usableLines.length > 1) return { type: "MultiLineString", coordinates: usableLines };
  if (hasOrderedItinerary) {
    const ordered = indexedItineraryPoints
      .filter(({ point }) => isPlausibleWgs84(point))
      .sort((a, b) => a.index - b.index)
      .map(({ point }) => point);
    const single = ordered.length === 1 ? ordered[0] : undefined;
    if (single !== undefined) return { type: "Point", coordinates: single };
    if (ordered.length > 1) return { type: "LineString", coordinates: ordered };
  }
  if (hasLinearByCoordinatesIntermediate) {
    const ordered = linearByCoordinatesPoints
      .filter(({ point }) => isPlausibleWgs84(point))
      .sort((a, b) => a.order - b.order || a.sequence - b.sequence)
      .map(({ point }) => point);
    const single = ordered.length === 1 ? ordered[0] : undefined;
    if (single !== undefined) return { type: "Point", coordinates: single };
    if (ordered.length > 1) return { type: "LineString", coordinates: ordered };
  }
  if (hasLinearPath) {
    const ordered = linearPathPoints.filter(isPlausibleWgs84);
    const single = ordered.length === 1 ? ordered[0] : undefined;
    if (single !== undefined) return { type: "Point", coordinates: single };
    if (ordered.length > 1) return { type: "LineString", coordinates: ordered };
  }
  const singlePoint = usablePoints.length === 1 ? usablePoints[0] : undefined;
  if (singlePoint !== undefined) return { type: "Point", coordinates: singlePoint };
  if (usablePoints.length > 1) return { type: "MultiPoint", coordinates: usablePoints };
  return null;
}

/** The diversion route geometry from an `alternativeRoute`, when it is linear. */
export function detourGeometryOf(
  rec: XmlObject,
  reproject?: Reprojector | null,
  lonFirst = false,
): RoadEvent["detourGeometry"] {
  const g = resolveGeometryFrom(getXmlChild(rec, "alternativeRoute"), reproject, lonFirst);
  return g && (g.type === "LineString" || g.type === "MultiLineString") ? g : undefined;
}
