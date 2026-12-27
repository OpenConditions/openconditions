import {
  type CatalogFeed,
  clean,
  feedProvenance,
  recordSkipped,
} from "@openconditions/ingest-framework";
import { sourceRecordId } from "@openconditions/model";
import type { ImageRedistribution } from "./camera.js";

/**
 * An encoded dot, slash or backslash, which an upstream may decode into a
 * segment climbing out of an image host's path prefix: refused in a feed's
 * `imageHosts` entry and in a still's path below one.
 */
export const ENCODED_SEPARATOR = /%(?:2e|2f|5c)/i;

/**
 * What a camera record takes from its feed: its identity, its terms, the
 * hosts its stills live on, and what the images' licence allows where the
 * feed says so itself.
 */
export type CamerasFeed = Pick<
  CatalogFeed,
  "id" | "format" | "attribution" | "license" | "licenseUrl" | "accessMode" | "onDemand" | "region"
> & {
  cameras?: { imageHosts?: readonly string[]; imageRedistribution?: ImageRedistribution };
};

export { instantOf, pointLocation, utcInstant } from "@openconditions/ingest-framework";

/**
 * A publisher's camera id as a feature id takes it: every character outside
 * `[A-Za-z0-9._:-]` becomes `_`.
 */
export const cameraKey = (cameraId: string): string => cameraId.replace(/[^A-Za-z0-9._:-]/g, "_");

/** The id of a camera's feature. */
export function cameraFeatureId(feed: Pick<CamerasFeed, "id">, cameraId: string): string {
  return sourceRecordId("feature", feed.id, cameraId, cameraKey(cameraId));
}

/**
 * A record's provenance. `upstream` credits the publisher a relaying feed
 * took the record from, beside the feed's own attribution.
 */
export function provenance(
  feed: CamerasFeed,
  recordId: string,
  upstream?: string,
): Record<string, unknown> {
  return feedProvenance(feed, recordId, feed.accessMode ?? "bulk", upstream);
}

export const UNLOCATED = {
  geometry: null,
  extent: "none",
  geometryOrigin: "none",
  fuzziness: "exact",
} as const;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A string field, trimmed; a number is read as its decimal text, anything else is absent. */
export function textOf(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? clean(value) : undefined;
}

/** A finite number, or a string holding one; anything else is absent. */
export function numberOf(value: unknown): number | undefined {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** A `[lon, lat]` the model can place: finite, in range, and not the null island a missing position reads as. */
export function lonLat(lon: unknown, lat: unknown): [number, number] | undefined {
  const x = numberOf(lon);
  const y = numberOf(lat);
  if (x === undefined || y === undefined) return undefined;
  if (Math.abs(x) > 180 || Math.abs(y) > 90 || (x === 0 && y === 0)) return undefined;
  return [x, y];
}

const absent = (value: unknown): boolean =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "");

/**
 * Why a record's position gave no `lonLat`: `no_geometry` when it states
 * none (both coordinates absent, or the null island a missing position reads
 * as), else `malformed`, a position given but broken.
 */
export function positionSkip(lon: unknown, lat: unknown): "no_geometry" | "malformed" {
  if (absent(lon) && absent(lat)) return "no_geometry";
  return numberOf(lon) === 0 && numberOf(lat) === 0 ? "no_geometry" : "malformed";
}

/** A camera must name an ID and a usable point. Count just the first failure. */
export function placedCamera(feedId: string, id: unknown, lon: unknown, lat: unknown) {
  const cameraId = textOf(id);
  if (cameraId === undefined) {
    recordSkipped(feedId, "malformed");
    return undefined;
  }
  const point = lonLat(lon, lat);
  if (point === undefined) {
    recordSkipped(feedId, positionSkip(lon, lat));
    return undefined;
  }
  return { cameraId, point };
}

/** A URL the model can hold with one of `protocols`; anything else is undefined. */
export function urlOf(
  value: string | undefined,
  protocols: readonly string[] = ["http:", "https:"],
): string | undefined {
  const text = clean(value);
  if (text === undefined || !URL.canParse(text)) return undefined;
  return protocols.includes(new URL(text).protocol) ? text : undefined;
}

/** Protocols a stream may load over; the browser plays it, nothing proxies it. */
const STREAM_PROTOCOLS = ["http:", "https:", "rtsp:", "rtsps:"];
export const streamUrlOf = (value: string | undefined) => urlOf(value, STREAM_PROTOCOLS);

export { clean, entryOf, freshness, jsonOf } from "@openconditions/ingest-framework";
