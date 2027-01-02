import {
  type CatalogFeed,
  feedProvenance,
  type RecordDraft,
} from "@openconditions/ingest-framework/importer";
import { observationId } from "@openconditions/model";

/** What a vehicle record takes from its feed: its identity, its format and its terms. */
export type VehiclesFeed = Pick<
  CatalogFeed,
  "id" | "format" | "attribution" | "license" | "licenseUrl"
>;

/**
 * A record's provenance: the feed is its source, in the feed's format, read
 * in bulk; `recordId` is the publisher's own id of the record, and
 * `upstream` credits the system or owner the publisher took it from.
 */
export function provenance(
  feed: VehiclesFeed,
  recordId: string,
  upstream?: string,
): Record<string, unknown> {
  return feedProvenance(feed, recordId, "bulk", upstream);
}

export { epochOf, pointLocation, utcInstant } from "@openconditions/ingest-framework/importer";

/** An observation draft with its id, which names its series and instant. */
export function withObservationId(feed: Pick<VehiclesFeed, "id">, draft: RecordDraft): RecordDraft {
  return { id: observationId(feed.id, draft as never), ...draft };
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A `[lon, lat]` the model can place: finite, in range, and not the null island a missing position reads as. */
export function lonLat(position: unknown): [number, number] | undefined {
  if (!Array.isArray(position)) return undefined;
  const [x, y] = position as unknown[];
  if (typeof x !== "number" || typeof y !== "number") return undefined;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  if (Math.abs(x) > 180 || Math.abs(y) > 90 || (x === 0 && y === 0)) return undefined;
  return [x, y];
}

export { jsonOf } from "@openconditions/ingest-framework/importer";
