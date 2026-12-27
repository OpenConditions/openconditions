import { coreLog } from "@openconditions/core";
import { recordSkipped } from "@openconditions/ingest-framework";
import type { LineString, Point } from "geojson";
import type { FlowContext, FlowSites } from "./flow-output.js";
import {
  type FlowParse,
  type FlowReading,
  measuredReading,
  plausibleSpeed,
  unreadStatus,
} from "./flow-reading.js";
import { jsonValue, num } from "./reader-fields.js";
import type { SourceDescriptor } from "./types.js";

type FlowGeometry = Point | LineString;

/** The geometry types {@link toFlowGeometry} reads a position from. */
const READ_GEOMETRY_TYPES = new Set([
  "Point",
  "LineString",
  "MultiLineString",
  "GeometryCollection",
]);

/** First usable [lon,lat] LineString or Point from a GeoJSON geometry, else null. */
function toFlowGeometry(geom: unknown): FlowGeometry | null {
  if (!geom || typeof geom !== "object") return null;
  const g = geom as { type?: unknown; coordinates?: unknown; geometries?: unknown };
  if (g.type === "Point" && Array.isArray(g.coordinates) && g.coordinates.length >= 2) {
    return {
      type: "Point",
      coordinates: [Number(g.coordinates[0]), Number(g.coordinates[1])],
    } as Point;
  }
  if (g.type === "LineString" && Array.isArray(g.coordinates) && g.coordinates.length >= 2) {
    return { type: "LineString", coordinates: g.coordinates as [number, number][] } as LineString;
  }
  // Some segment feeds publish MultiLineString; use the first member line so each
  // observation carries a plain LineString (the model constraint).
  if (
    g.type === "MultiLineString" &&
    Array.isArray(g.coordinates) &&
    Array.isArray(g.coordinates[0]) &&
    (g.coordinates[0] as unknown[]).length >= 2
  ) {
    return {
      type: "LineString",
      coordinates: g.coordinates[0] as [number, number][],
    } as LineString;
  }
  // A GeometryCollection (some government GeoJSON, e.g. an older Victoria layout)
  // wraps member geometries; recurse into the first usable one.
  if (g.type === "GeometryCollection" && Array.isArray(g.geometries)) {
    for (const member of g.geometries) {
      const resolved = toFlowGeometry(member);
      if (resolved) return resolved;
    }
  }
  return null;
}

/**
 * Parse a plain GeoJSON `FeatureCollection` traffic feed, one reading per
 * road segment. Driven entirely by the feed's `flowMap` field mapping, so a
 * single parser serves every feed that publishes features with inline
 * geometry plus flat `properties` carrying a per-segment average speed and/or
 * categorical traffic status — OpenDataSoft exports (Rennes, Bordeaux) and
 * Azure-APIM GeoJSON (Victoria Freeway Travel Time) alike. A segment without
 * a geometry of a type it reads is skipped as having no geometry; one whose
 * geometry is broken, or whose status it cannot read and that has no speed, as
 * malformed. A segment with neither a speed nor a status says nothing this
 * cycle and is left out. A status it cannot read beside a speed leaves the
 * reading without a level, recorded as an unknown value.
 */
export function parseGeojsonFlow(
  input: string | Buffer,
  src: SourceDescriptor,
  _sites: FlowSites | undefined,
  _ctx: FlowContext,
): FlowParse {
  const mapping = src.flowMap;
  if (!mapping) return { readings: [], failed: true };

  const payload = jsonValue(input);
  const features = (payload as { features?: unknown })?.features;
  // A hard failure (error page, wrong shape) has no features array at all; a
  // well-formed FeatureCollection with zero features is a legitimate empty cycle.
  if (!Array.isArray(features)) return { readings: [], failed: true };

  const readings: FlowReading[] = [];
  for (const feature of features) {
    try {
      if (!feature || typeof feature !== "object") {
        recordSkipped(src.id, "malformed");
        continue;
      }
      const props = ((feature as { properties?: unknown }).properties ?? {}) as Record<
        string,
        unknown
      >;
      const rawGeometry = (feature as { geometry?: unknown }).geometry;
      const geometry = toFlowGeometry(rawGeometry);
      if (!geometry) {
        const type = (rawGeometry as { type?: unknown } | null | undefined)?.type;
        recordSkipped(
          src.id,
          typeof type === "string" && READ_GEOMETRY_TYPES.has(type) ? "malformed" : "no_geometry",
        );
        continue;
      }

      const rawId = props[mapping.idField];
      const siteId = rawId != null && rawId !== "" ? String(rawId) : `feat-${readings.length + 1}`;

      const rawSpeed = mapping.speedField ? num(props[mapping.speedField]) : undefined;
      const speedKph = plausibleSpeed(rawSpeed) ? rawSpeed : undefined;
      const rawFreeFlow = mapping.freeFlowField ? num(props[mapping.freeFlowField]) : undefined;
      const freeFlowKph = rawFreeFlow != null && rawFreeFlow > 0 ? rawFreeFlow : undefined;

      let trafficStatus: string | undefined;
      if (mapping.statusField) {
        const raw = props[mapping.statusField];
        const rawStr = raw != null ? String(raw) : undefined;
        trafficStatus = rawStr != null ? (mapping.statusMap?.[rawStr] ?? rawStr) : undefined;
      }
      const at =
        mapping.updatedField && typeof props[mapping.updatedField] === "string"
          ? (props[mapping.updatedField] as string)
          : undefined;

      const reading = measuredReading({
        site: siteId,
        geometry,
        ...(at !== undefined ? { at } : {}),
        ...(speedKph != null ? { speedKph } : {}),
        ...(trafficStatus != null ? { trafficStatus } : {}),
        ...(freeFlowKph != null ? { freeFlowKph } : {}),
      });
      const statusUnread = unreadStatus(trafficStatus);
      if (reading) {
        if (statusUnread) recordSkipped(src.id, "unknown_value");
        readings.push(reading);
      } else if (statusUnread) {
        recordSkipped(src.id, "malformed");
      }
    } catch (err) {
      coreLog.warn("[geojson-flow] skipped malformed feature:", err);
      recordSkipped(src.id, "malformed");
    }
  }

  return { readings };
}
