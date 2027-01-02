import {
  type Severity,
  type SourceTimes,
  sourceTimestamp,
  validityBound,
} from "@openconditions/core";
import {
  readFeatureCollection,
  readField,
  recordSkipped,
  reprojectGeometry,
  statedId,
} from "@openconditions/ingest-framework/importer";
import { jcs, sha256Hex } from "@openconditions/model";
import { type RoadClassification, registeredClassification } from "@openconditions/model-roads";
import type { Geometry } from "geojson";
import { dedupeRoadEvents, dropSupersededRoadEvents } from "./dedupe.js";
import { skipEvent } from "./event-skips.js";
import { feedOrigin } from "./feed-origin.js";
import {
  type GeoJsonMapping,
  type GeoJsonRecordFilter,
  isRoadEventType,
  type RoadEvent,
  type RoadEventType,
} from "./model.js";
import { str } from "./reader-fields.js";
import { type CoarseType, coarseOf, coarseType } from "./situation/classes.js";
import { entryOf } from "./situation/location.js";
import type { SourceDescriptor } from "./types.js";

/**
 * Generic reader for plain GeoJSON FeatureCollections and Esri ArcGIS
 * `f=geojson` exports. Driven entirely by the feed's {@link GeoJsonMapping}
 * (which `properties` keys carry id/type/headline/severity/road/timestamp), so
 * adding such a source is a registry entry, not new code. Geometry is taken
 * verbatim (GeoJSON is WGS84 per RFC 7946); the whole `properties` object is
 * preserved in `sourceRaw` so nothing is dropped.
 */

interface Feature {
  id?: string | number;
  geometry?: Geometry | null;
  properties?: Record<string, unknown> | null;
}

/** Dotted-path lookup within a feature's `properties`. */
function get(props: Record<string, unknown>, path: string | undefined): unknown {
  if (!path) return undefined;
  if (path in props) return props[path];
  let cur: unknown = props;
  for (const part of path.split(".")) {
    if (cur && typeof cur === "object") cur = (cur as Record<string, unknown>)[part];
    else return undefined;
  }
  return cur;
}

/**
 * A feature's properties as the mapping reads them: values the feed writes
 * for "nothing" (`nullValues`, e.g. the string `"null"` or `"keine Meldung"`)
 * are absent. The raw properties are kept as published.
 */
function withoutPlaceholders(
  props: Record<string, unknown>,
  mapping: GeoJsonMapping,
): Record<string, unknown> {
  const placeholders = mapping.nullValues;
  if (!placeholders?.length) return props;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (typeof value === "string" && placeholders.includes(value.trim())) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Whether a feature satisfies every one of the clauses. A missing value passes
 * an `exclude` clause (there is nothing to exclude) and fails an `include` one
 * (there is nothing to match), so a sparse discriminator narrows rather than
 * silently widening the set.
 */
function satisfies(
  props: Record<string, unknown>,
  clauses: readonly GeoJsonRecordFilter[],
): boolean {
  return clauses.every((clause) => {
    const value = str(get(props, clause.field));
    if (clause.include && (value === undefined || !clause.include.includes(value))) return false;
    if (clause.exclude && value !== undefined && clause.exclude.includes(value)) return false;
    const matches = (patterns: string[]) =>
      value !== undefined && patterns.some((p) => new RegExp(p, "iu").test(value));
    if (clause.includeMatching && !matches(clause.includeMatching)) return false;
    if (clause.excludeMatching && matches(clause.excludeMatching)) return false;
    return true;
  });
}

/** Only numeric fields and nonblank numeric strings can supply coordinates. */
function coordinate(value: unknown): number {
  if (typeof value === "number") return value;
  return typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
}

/**
 * A LineString from four WGS84 lon/lat properties, for feeds that publish a
 * segment's endpoints as columns rather than as geometry (Iceland's line layer
 * ships `geometry: null` beside WGS84 START/END columns while its own geometry
 * is EPSG:3057). Properties are never reprojected — the values must already be
 * WGS84. Returns undefined unless all four parse.
 */
function synthesizeLine(
  props: Record<string, unknown>,
  mapping: GeoJsonMapping,
): Geometry | undefined {
  const { startLonField, startLatField, endLonField, endLatField } = mapping;
  if (!startLonField || !startLatField || !endLonField || !endLatField) return undefined;
  const coords = [
    [coordinate(get(props, startLonField)), coordinate(get(props, startLatField))],
    [coordinate(get(props, endLonField)), coordinate(get(props, endLatField))],
  ];
  if (coords.some(([lon, lat]) => !Number.isFinite(lon) || !Number.isFinite(lat))) return undefined;
  return { type: "LineString", coordinates: coords };
}

type MappedType = NonNullable<GeoJsonMapping["typeMap"]>[string];

/** When spellings collide, prefer the existing lowercase key, then the first listed. */
function foldedTypes(mapping: GeoJsonMapping): Map<string, MappedType> {
  const folded = new Map<string, MappedType>();
  for (const [key, value] of Object.entries(mapping.typeMap ?? {})) {
    const lower = key.toLowerCase();
    if (key === lower || !folded.has(lower)) folded.set(lower, value);
  }
  return folded;
}

/**
 * What a feature's type value means under the feed's mapping: its `typeMap`
 * entry, else the feed's `defaultType`. A situation-code entry is the
 * classification, and the coarse type follows from it. `unmapped` is set
 * when the mapping has a `typeMap` and the value names nothing it reads.
 */
function resolveType(
  rawType: string | undefined,
  mapping: GeoJsonMapping,
  folded: ReadonlyMap<string, MappedType>,
): CoarseType & { classification?: RoadClassification; unmapped?: true } {
  const mapped =
    rawType && mapping.typeMap
      ? (entryOf(mapping.typeMap, rawType) ?? folded.get(rawType.toLowerCase()))
      : undefined;
  if (mapped !== undefined && isRoadEventType(mapped)) return coarseType(mapped);
  const classification = mapped !== undefined ? registeredClassification(mapped) : undefined;
  if (classification !== undefined) return { ...coarseOf(classification), classification };
  const fallback = coarseType(mapping.defaultType ?? "other");
  return rawType !== undefined && mapping.typeMap !== undefined
    ? { ...fallback, unmapped: true }
    : fallback;
}

/**
 * A feature's severity under the feed's `severityMap`; `unmapped` when the map
 * does not hold the value. A mapped value is declared only where the field is
 * the publisher's own severity scale (`severityStated`), else assessed.
 */
function resolveSeverity(
  raw: string | undefined,
  mapping: GeoJsonMapping,
): { severity: Severity; severitySource: RoadEvent["severitySource"]; unmapped?: true } {
  if (raw && (mapping.severityMap || mapping.severityPatterns)) {
    const severitySource = mapping.severityStated ? "declared" : "assessed";
    const mapped = mapping.severityMap?.[raw] ?? mapping.severityMap?.[raw.toLowerCase()];
    if (mapped) return { severity: mapped, severitySource };
    const matched = mapping.severityPatterns?.find((p) => new RegExp(p.match, "iu").test(raw));
    if (matched) return { severity: matched.severity, severitySource };
    return { severity: "unknown", severitySource: "derived", unmapped: true };
  }
  return { severity: "unknown", severitySource: "derived" };
}

/** Whether the feed marks a feature as a follow-up of an earlier record (see `followUp`). */
function isFollowUp(props: Record<string, unknown>, mapping: GeoJsonMapping): boolean {
  if (!mapping.followUp) return false;
  const marker = str(get(props, mapping.followUp.field));
  return marker !== undefined && mapping.followUp.prefixes.some((p) => marker.startsWith(p));
}

/** How the feed writes its validity's times: its zone, its UTC marks, its days. */
const timesOf = (src: SourceDescriptor, mapping: GeoJsonMapping): SourceTimes => ({
  ...(src.timeZone ? { timeZone: src.timeZone } : {}),
  ...(src.localTimesMarkedUtc ? { localTimesMarkedUtc: true } : {}),
  ...(mapping.validityDaysAtMidnight ? { daysAtMidnight: true } : {}),
});

/** One bound of a feature's validity ({@link validityBound}), null when it reads as none. */
const boundOf = (value: unknown, bound: "start" | "end", times: SourceTimes): string | null =>
  validityBound(value, bound, times) ?? null;

/**
 * One event per id. A publisher that exports a record in several parts (one
 * closure as several lines) repeats its id on each; the parts become one
 * event whose geometry holds them all, read as the first part says.
 */
function mergeParts(events: RoadEvent[]): RoadEvent[] {
  const byId = new Map<string, RoadEvent[]>();
  for (const e of events) {
    const parts = byId.get(e.id);
    if (parts) parts.push(e);
    else byId.set(e.id, [e]);
  }
  if (byId.size === events.length) return events;
  return [...byId.values()].map(([first, ...rest]) =>
    rest.length === 0
      ? (first as RoadEvent)
      : {
          ...(first as RoadEvent),
          geometry: joinGeometries([first, ...rest].map((p) => (p as RoadEvent).geometry)),
        },
  );
}

/** Several geometries as one: a Multi- geometry of one kind, else a collection. */
function joinGeometries(geometries: Geometry[]): Geometry {
  const flat = geometries.flatMap((g) => (g.type === "GeometryCollection" ? g.geometries : [g]));
  const kinds = new Set(flat.map((g) => g.type.replace(/^Multi/, "")));
  const [kind] = kinds;
  if (kinds.size === 1) {
    const coordinates = flat.flatMap((g) =>
      g.type.startsWith("Multi")
        ? (g as { coordinates: unknown[] }).coordinates
        : [(g as { coordinates: unknown }).coordinates],
    );
    if (kind === "Point") return { type: "MultiPoint", coordinates } as Geometry;
    if (kind === "LineString") return { type: "MultiLineString", coordinates } as Geometry;
    if (kind === "Polygon") return { type: "MultiPolygon", coordinates } as Geometry;
  }
  return { type: "GeometryCollection", geometries: flat } as Geometry;
}

/**
 * Both ends of a validity a feed writes in one field (`13.04.26 - 30.10.26`),
 * split at a dash between spaces. A dotted date with a two-digit year is of
 * this century. An end that does not parse is null, and so is a value that is
 * no range.
 */
function validityRange(
  value: unknown,
  times: SourceTimes,
): { validFrom: string | null; validTo: string | null } {
  // A dash with whitespace on both sides; one character of lookaround each
  // keeps the split linear on a long run of spaces.
  const ends =
    typeof value === "string" ? value.split(/(?<=\s)[-–](?=\s)/u).map((end) => end.trim()) : [];
  const [from, to] = ends;
  if (ends.length !== 2 || from === undefined || to === undefined) {
    return { validFrom: null, validTo: null };
  }
  const fullYear = (end: string) => end.replace(/^(\d{1,2}\.\d{1,2}\.)(\d{2})$/, "$120$2");
  return {
    validFrom: boundOf(fullYear(from), "start", times),
    validTo: boundOf(fullYear(to), "end", times),
  };
}

/** A field's text, or the part of it its pattern finds. */
const textAt = (
  props: Record<string, unknown>,
  ref: GeoJsonMapping["roadField"],
): string | undefined => {
  const value = typeof ref === "object" ? readField(props, ref) : get(props, ref);
  return str(value)?.trim() || undefined;
};

/** The slip road a feature is on, under `rampField`. */
function slipRoadOf(
  props: Record<string, unknown>,
  mapping: GeoJsonMapping,
): "exit" | "entry" | undefined {
  const ramp = textAt(props, mapping.rampField)?.toLowerCase();
  if (ramp === undefined) return undefined;
  if (/^(?:off|exit)/.test(ramp)) return "exit";
  return /^(?:on|entry)/.test(ramp) ? "entry" : undefined;
}

/** What the feed's `closed` clauses make of the road, if anything. */
function roadStateOf(
  props: Record<string, unknown>,
  mapping: GeoJsonMapping,
  type: RoadEventType,
): "closed" | "some_lanes_closed" | undefined {
  const { closed } = mapping;
  if (closed === undefined) return undefined;
  if (satisfies(props, closed)) return "closed";
  const stated = closed.some(({ field }) => str(get(props, field)) !== undefined);
  return type === "road_closure" && stated ? "some_lanes_closed" : undefined;
}

/** A count of lanes: a whole number from 0, else nothing. */
const laneCount = (value: unknown): number | undefined => {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : undefined;
};

/**
 * The lanes a feature closes, of how many, under `lanesTotalField` and
 * `lanesClosedField`. A record closing no lane states no lane restriction, so
 * it carries none; closed lanes beyond the total are no count.
 */
function lanesOf(
  props: Record<string, unknown>,
  mapping: GeoJsonMapping,
): { total?: number; closed: number } | undefined {
  if (!mapping.lanesClosedField) return undefined;
  const closed = laneCount(get(props, mapping.lanesClosedField));
  const total = laneCount(get(props, mapping.lanesTotalField));
  if (closed === undefined || closed === 0) return undefined;
  if (total !== undefined && (total === 0 || closed > total)) return undefined;
  return { ...(total !== undefined ? { total } : {}), closed };
}

function defaultHeadline(type: RoadEventType): string {
  return type === "other"
    ? "Traffic information"
    : type.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

export function parseGeoJson(input: string | Buffer, src: SourceDescriptor): RoadEvent[] {
  const collection = readFeatureCollection(input);
  return featuresToRoadEvents(collection.features as Feature[], collection.crs, src, "geojson");
}

/**
 * Map an array of (GeoJSON or pseudo) features to RoadEvents via the feed's
 * GeoJsonMapping. Shared by the GeoJSON reader and the flat-JSON reader (which
 * passes records as `{ geometry: null, properties }` and relies on
 * lonField/latField for geometry). `format` is stamped as the sourceFormat.
 */
export function featuresToRoadEvents(
  features: Feature[],
  collectionCrs: string | undefined,
  src: SourceDescriptor,
  format: "geojson" | "flatjson",
): RoadEvent[] {
  const mapping = src.geojson ?? {};
  const folded = foldedTypes(mapping);
  const out: RoadEvent[] = [];
  const followUps = new Set<RoadEvent>();
  let unknownValues = 0;
  // One instant for the whole payload: duplicates the dedupe folds tie on it.
  const now = new Date().toISOString();

  features.forEach((feature, index) => {
    // A feature, or its properties, that is no object has no fields to map.
    if (
      feature === null ||
      typeof feature !== "object" ||
      (feature.properties != null && typeof feature.properties !== "object")
    ) {
      skipEvent(src.id, "malformed");
      return;
    }
    const raw = (feature.properties ?? {}) as Record<string, unknown>;
    const props = withoutPlaceholders(raw, mapping);
    const ownId = mapping.featureId ? str(feature.id) : undefined;
    const parts = mapping.idFields?.map((field) => get(props, field) ?? null);
    const localId =
      ownId ??
      (parts !== undefined
        ? sha256Hex(jcs(parts)).slice(0, 16)
        : (str(get(props, mapping.idField)) ?? String(index)));
    // An id made of several fields names an entry only where it has them all.
    const listed = statedId(
      mapping.featureId ? feature.id : undefined,
      parts === undefined
        ? get(props, mapping.idField)
        : parts.every((part) => part !== null && typeof part !== "object")
          ? localId
          : undefined,
    );
    const filter = mapping.filter ?? [];
    if (filter.some(({ field }) => typeof (get(props, field) ?? "") === "object")) {
      // Nobody can read whether it is one of those the feed is for.
      skipEvent(src.id, "malformed", listed);
      return;
    }
    if (!satisfies(props, filter)) return;

    // Prefer explicit WGS84 lon/lat property fields when configured (for feeds
    // whose `geometry` is in a national grid we can't reproject in closed form).
    let geometry: Geometry | undefined;
    if (mapping.lonField && mapping.latField) {
      const lon = coordinate(get(props, mapping.lonField));
      const lat = coordinate(get(props, mapping.latField));
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        geometry = { type: "Point", coordinates: [lon, lat] };
      }
    }
    if (!geometry) {
      const rawGeometry = feature.geometry;
      // Accept any geometry that carries shape: coordinates, or a
      // GeometryCollection's nested geometries (Berlin VIZ mixes Point+LineString).
      const hasShape =
        typeof rawGeometry?.type === "string" &&
        Array.isArray(
          rawGeometry.type === "GeometryCollection"
            ? rawGeometry.geometries
            : rawGeometry.coordinates,
        );
      if (hasShape) {
        // CRS may be declared on the collection (ArcGIS/WFS) or per-geometry
        // (Brussels OGC API). Reproject to WGS84 when it's a known projected grid.
        geometry = reprojectGeometry(rawGeometry, collectionCrs);
      } else {
        // Last resort before dropping the record: endpoints published as WGS84
        // columns rather than as geometry.
        geometry = synthesizeLine(props, mapping);
        if (!geometry) {
          skipEvent(src.id, "no_geometry", listed);
          return;
        }
      }
    }

    const rawType = str(get(props, mapping.typeField));
    const ownType = resolveType(rawType, mapping, folded);
    const broader = mapping.typeFallbackField && ownType.unmapped;
    const { type, category, isPlanned, classification, unmapped } = broader
      ? resolveType(str(get(props, mapping.typeFallbackField)), mapping, folded)
      : ownType;
    const sourceHeadline = str(get(props, mapping.headlineField));
    const headline = sourceHeadline ?? defaultHeadline(type);
    const road = textAt(props, mapping.roadField);
    const direction = textAt(props, mapping.directionField);
    const slipRoad = slipRoadOf(props, mapping);
    const roadState = roadStateOf(props, mapping, type);
    // A closure states its own effect; its lane figures would replace it. A
    // record of another type closing every lane it counts contradicts its type
    // (Berlin's "keine Sperrung" works closing 1 of 1): it closes some, not all.
    const whole = roadState === "closed" || (type === "road_closure" && roadState === undefined);
    const counted = whole ? undefined : lanesOf(props, mapping);
    const lanes =
      counted?.total !== undefined && counted.closed >= counted.total
        ? { closed: counted.closed }
        : counted;
    const updated = str(get(props, mapping.updatedField));
    const times = timesOf(src, mapping);
    const recordTime = sourceTimestamp(updated, times);
    const severityToken = str(get(props, mapping.severityField))?.trim();
    const { unmapped: severityUnmapped, ...severity } = resolveSeverity(severityToken, mapping);
    if (unmapped) unknownValues++;
    if (severityUnmapped) unknownValues++;
    const followUp = isFollowUp(props, mapping);

    const event: RoadEvent = {
      id: `${src.id}:${localId}`,
      source: src.id,
      sourceFormat: format,
      domain: "roads",
      kind: "event",
      situation: {
        ...(classification !== undefined ? { classification } : {}),
        ...(recordTime !== undefined ? { sourceUpdatedAt: recordTime } : {}),
        ...(sourceHeadline === undefined ? { headlineFromSource: false as const } : {}),
        ...(severityToken ? { severityRaw: severityToken } : {}),
        ...(slipRoad !== undefined ? { closureScope: "ramp" as const } : {}),
        endPlanned: true as const,
      },
      type,
      subtype: rawType,
      category,
      isPlanned,
      ...severity,
      status: "active",
      geometry,
      roads: road ? [{ name: road, ...(slipRoad ? { carriageway: slipRoad } : {}) }] : [],
      ...(roadState !== undefined ? { roadState } : {}),
      ...(direction !== undefined ? { direction } : {}),
      ...(lanes !== undefined ? { lanesAffected: lanes } : {}),
      headline,
      description: str(get(props, mapping.descriptionField)),
      // Only projected when the mapping declares the fields, so feeds without
      // dates keep emitting no validity at all rather than an explicit null.
      ...(mapping.validityRangeField
        ? validityRange(get(props, mapping.validityRangeField), times)
        : {}),
      ...(mapping.validFromField
        ? { validFrom: boundOf(get(props, mapping.validFromField), "start", times) }
        : {}),
      ...(mapping.validToField
        ? { validTo: boundOf(get(props, mapping.validToField), "end", times) }
        : {}),
      sourceRaw: raw,
      origin: feedOrigin(src),
      dataUpdatedAt: recordTime ?? updated ?? now,
      fetchedAt: now,
      isStale: false,
    };
    out.push(event);
    if (followUp) followUps.add(event);
  });

  recordSkipped(src.id, "unknown_value", unknownValues);

  return dedupeRoadEvents(mergeParts(dropSupersededRoadEvents(out, (e) => followUps.has(e))));
}
