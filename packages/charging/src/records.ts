import type { CatalogFeed } from "@openconditions/ingest-framework/importer";
import { clean, utcInstant } from "@openconditions/ingest-framework/importer";
import { Bcp47, sourceRecordId } from "@openconditions/model";

/** What a charging record takes from its feed. */
export type ChargingFeed = Pick<
  CatalogFeed,
  "id" | "format" | "attribution" | "license" | "licenseUrl" | "accessMode" | "onDemand" | "region"
>;

/** The upstream publishers an aggregator took a record from. */
export type Upstream = NonNullable<import("@openconditions/model").MergedSource["upstream"]>;

/** 0000-01-01T00:00:00Z and the last millisecond of 9999: the instants RFC 3339's four-digit years reach. */
const FIRST_INSTANT_MS = -62_167_219_200_000;
const LAST_INSTANT_MS = 253_402_300_799_999;

/**
 * {@link utcInstant} of a time in milliseconds; undefined for one that is
 * not a time, or whose year RFC 3339 cannot write (a source's `+012026`).
 */
export function utcInstantOf(ms: number): string | undefined {
  return Number.isFinite(ms) && ms >= FIRST_INSTANT_MS && ms <= LAST_INSTANT_MS
    ? utcInstant(new Date(ms))
    : undefined;
}

/** Reserve an unused component key without displacing any original key. */
export function reserveKey(reserved: Set<string>, preferred: string): string {
  let key = preferred;
  for (let suffix = 2; reserved.has(key); suffix++) key = `${preferred}:${suffix}`;
  reserved.add(key);
  return key;
}

// Reuse the collator across the register. Leading zeroes can make distinct ids tie.
export const naturalOrder = new Intl.Collator("en", { numeric: true }).compare;
export const compareIds = (a: string, b: string) =>
  naturalOrder(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/** The id of a site's feature. */
export function siteId(feed: Pick<ChargingFeed, "id">, stationId: string): string {
  return sourceRecordId("feature", feed.id, stationId);
}

export const UNLOCATED = {
  geometry: null,
  extent: "none",
  geometryOrigin: "none",
  fuzziness: "exact",
} as const;

/**
 * A copy of `text` that shares no memory with the document it was cut from:
 * a substring of a parsed XML document can keep the whole decoded document
 * alive, and a status index outlives the poll.
 */
export const detached = (text: string): string => Buffer.from(text, "utf8").toString("utf8");

/**
 * A code table's own entry for `key`: a source value that names an
 * inherited property (`constructor`, `toString`, `__proto__`) is no entry.
 */
export function own<T>(table: Readonly<Record<string, T>>, key: string | undefined): T | undefined {
  return key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** Report unrecognized codes. Missing and explicitly unmapped codes are both silent. */
export function lookup<T>(
  table: Readonly<Record<string, T | null>>,
  value: string | undefined,
  unknown: (value: string) => void,
): T | undefined {
  if (value === undefined) return undefined;
  if (!Object.hasOwn(table, value)) {
    unknown(value);
    return undefined;
  }
  return table[value] ?? undefined;
}

/**
 * A source's language tag as the model holds it: a well-formed BCP 47 tag,
 * else `und`. A malformed tag says nothing about the text's language, and
 * the text is still worth keeping.
 */
export function languageOf(value: string | undefined): string {
  const tag = clean(value);
  return tag !== undefined && Bcp47.safeParse(tag).success ? tag : "und";
}

export {
  clean,
  freshness,
  pointLocation,
  siteProvenance as provenance,
  utcInstant,
  webUrl,
} from "@openconditions/ingest-framework/importer";
