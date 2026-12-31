import {
  type CatalogFeed,
  feedProvenance,
  pointLocation as point,
} from "@openconditions/ingest-framework/importer";
import { sourceRecordId } from "@openconditions/model";

/** What a weather record takes from its feed: its identity and its terms. */
export type WeatherFeed = Pick<
  CatalogFeed,
  "id" | "format" | "attribution" | "license" | "licenseUrl" | "accessMode"
>;

export { instantOf, utcInstant } from "@openconditions/ingest-framework/importer";

/**
 * A publisher's station id as a feature id takes it: every character outside
 * `[A-Za-z0-9._:-]` becomes `_`.
 */
export const stationKey = (stationId: string): string =>
  stationId.replace(/[^A-Za-z0-9._:-]/g, "_");

/** The id of a station's feature. */
export function stationFeatureId(feed: Pick<WeatherFeed, "id">, stationId: string): string {
  return sourceRecordId("feature", feed.id, stationId, stationKey(stationId));
}

/** A record's provenance, crediting the feed's publisher under its licence. */
export function provenance(feed: WeatherFeed, recordId: string): Record<string, unknown> {
  return feedProvenance(feed, recordId, feed.accessMode ?? "bulk");
}

export function pointLocation(coordinates: readonly [number, number]): Record<string, unknown> {
  return point(coordinates, "source");
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A string field, trimmed; a number is read as its decimal text, anything else is absent. */
export function textOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text : undefined;
}

/** A finite number; anything else, a numeric string included, is absent. */
export function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A `[lon, lat]` the model can place: finite, in range, and not the null island a missing position reads as. */
export function lonLat(lon: unknown, lat: unknown): [number, number] | undefined {
  const x = numberOf(lon);
  const y = numberOf(lat);
  if (x === undefined || y === undefined) return undefined;
  if (Math.abs(x) > 180 || Math.abs(y) > 90 || (x === 0 && y === 0)) return undefined;
  return [x, y];
}

export { jsonOf } from "@openconditions/ingest-framework/importer";
