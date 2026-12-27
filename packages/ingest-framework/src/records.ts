import type { MergedSource } from "@openconditions/model";
import type { CatalogFeed } from "./catalog/types.js";
import { utcInstant } from "./instants.js";

type ProvenanceFeed = Pick<CatalogFeed, "id" | "format" | "attribution" | "license" | "licenseUrl">;

export function feedProvenance(
  feed: ProvenanceFeed,
  recordId: string,
  accessMode: NonNullable<CatalogFeed["accessMode"]>,
  upstream?: string | MergedSource["upstream"],
): Record<string, unknown> {
  const publishers =
    typeof upstream === "string"
      ? [{ publisher: upstream }]
      : upstream?.length
        ? structuredClone(upstream)
        : undefined;
  return {
    origin: "feed",
    sourceId: feed.id,
    sourceFormat: feed.format,
    accessMode,
    recordId,
    attribution: {
      provider: feed.attribution,
      license: feed.license,
      ...(feed.licenseUrl === undefined ? {} : { licenseUrl: feed.licenseUrl }),
    },
    ...(publishers === undefined ? {} : { upstream: publishers }),
    privacy: { class: "authoritative" },
  };
}

export function siteProvenance(
  feed: ProvenanceFeed & Pick<CatalogFeed, "accessMode">,
  recordId: string,
  upstream?: MergedSource["upstream"],
): Record<string, unknown> {
  return feedProvenance(feed, recordId, feed.accessMode ?? "bulk", upstream);
}

export function pointLocation(
  point: readonly [number, number],
  geometryOrigin: "source" | "derived" = "source",
): Record<string, unknown> {
  return {
    geometry: { type: "Point", coordinates: [point[0], point[1]] },
    extent: "point",
    geometryOrigin,
    fuzziness: "exact",
  };
}

export function freshness(
  feed: Pick<CatalogFeed, "onDemand">,
  fetchedAt: string,
): Record<string, unknown> {
  const ttlSec = feed.onDemand?.ttlSec;
  if (ttlSec === undefined) return { fetchedAt };
  return { fetchedAt, expiresAt: utcInstant(new Date(Date.parse(fetchedAt) + ttlSec * 1000)) };
}
