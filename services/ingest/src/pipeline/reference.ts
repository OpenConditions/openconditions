import { coreLog } from "@openconditions/core/server";
import {
  type CatalogFeed,
  type Env,
  type FetchFn,
  feedEndpoint,
  feedSecretValues,
  redactSecrets,
  redactUrl,
  resolveEndpointUrls,
  resolveFeedTemplate,
} from "@openconditions/ingest-framework";
import { digestOnlyTee, type StreamTeeFactory } from "../raw/stream-tee.js";
import { bodyStreamFrom } from "./body-stream.js";
import { resolveMobilithekReference } from "./mobilithek-reference.js";
import { isSiteTableDecoder, readSiteTable } from "./site-table.js";
import { readStationRegistry } from "./station-registry.js";

interface CacheEntry {
  data: unknown;
  fetchedAt: number;
  /** When a load was last started, also one that failed. */
  triedAt: number;
  /** A payload named something the data does not hold. */
  outdated?: true;
}

/**
 * The shortest time between two loads of data a payload found outdated. A
 * publisher whose two documents disagree for hours must not have its table
 * downloaded on every poll.
 */
const OUTDATED_RELOAD_MS = 15 * 60_000;

/**
 * Decoded reference data by source and decoder. Keyed by what is fetched, not
 * by feed, so two feeds sharing a site table hold one copy of it.
 */
const cache = new Map<string, CacheEntry>();

/** Clears the in-process reference cache (used by tests). */
export function clearReferenceCaches(): void {
  cache.clear();
}

/** What names a reference endpoint's data in the cache; undefined when its URL lacks a credential. */
function cacheKeyOf(
  feed: CatalogFeed,
  role: string,
  env: Env,
): { key: string; url?: string } | undefined {
  const { decoder, reference } = feedEndpoint(feed, role);
  if (reference) return { key: `${decoder}\0${JSON.stringify(reference)}` };
  try {
    const url = resolveEndpointUrls(feed, role, env)[0];
    return url === undefined ? undefined : { key: `${decoder}\0${url}`, url };
  } catch {
    return undefined;
  }
}

/**
 * Has the next poll load a reference endpoint again although its cadence is
 * not up, because a payload names something its data does not hold.
 */
export function referenceOutdated(feed: CatalogFeed, role: string, env: Env = process.env): void {
  const entry = cache.get(cacheKeyOf(feed, role, env)?.key ?? "");
  if (entry) entry.outdated = true;
}

/** The endpoint's request headers, their `${field}`s filled; undefined when it declares none. */
function requestInit(feed: CatalogFeed, role: string, env: Env): RequestInit | undefined {
  const headers = feedEndpoint(feed, role).headers;
  if (!headers) return undefined;
  return {
    headers: Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k, resolveFeedTemplate(feed, v, env)]),
    ),
  };
}

/**
 * Loads one reference endpoint of a feed (a site table, a station registry)
 * with the decoder it names, cached in-process for the endpoint's
 * `cadenceSec`, so a large table is not refetched on every poll. Data a
 * payload found outdated ({@link referenceOutdated}) is loaded earlier. A `url`
 * endpoint is fetched as written; a Mobilithek `reference` endpoint resolves,
 * each time it is due, to the latest file of its offer. Every request goes
 * through `fetchFn`, the poll's guarded fetch, and the body through the tee,
 * which archives it as a raw reference payload when the poll keeps any.
 *
 * Never throws. Returns undefined when the URL names a credential that is not
 * set (a dormant table), or when loading fails with nothing cached; a later
 * failure with a warm cache returns the last good data, so a transient outage
 * never strips geometry mid-run.
 */
export async function loadReference(
  feed: CatalogFeed,
  role: string,
  fetchFn: FetchFn,
  now: () => number = Date.now,
  teeFor: StreamTeeFactory = digestOnlyTee,
  env: Env = process.env,
): Promise<unknown | undefined> {
  const endpoint = feedEndpoint(feed, role);
  const decoder = endpoint.decoder;
  if (decoder === undefined) throw new Error(`feed ${feed.id}: endpoint ${role} has no decoder`);

  const source = cacheKeyOf(feed, role, env);
  if (source === undefined) return undefined;
  const { key, url } = source;
  const cached = cache.get(key);
  if (cached) {
    const early = cached.outdated && now() - cached.triedAt >= OUTDATED_RELOAD_MS;
    if (now() - cached.fetchedAt < endpoint.cadenceSec * 1000 && !early) return cached.data;
    cached.triedAt = now();
  }

  // Scrubs the feed's own secret values out of anything logged or archived —
  // the URL itself, and any error message that embeds it.
  const secrets = feedSecretValues(feed, env);
  const redact = (s: string) => redactSecrets(redactUrl(s), secrets);
  try {
    let target: string;
    if (url !== undefined) {
      target = url;
    } else if (endpoint.reference !== undefined) {
      target = await resolveMobilithekReference(endpoint.reference, fetchFn);
    } else {
      return undefined;
    }
    const label = redact(target);
    const init = requestInit(feed, role, env);
    const data = isSiteTableDecoder(decoder)
      ? await readSiteTable(target, {
          decoder,
          label,
          gzip: endpoint.gzip ?? false,
          ...(init ? { init } : {}),
          stream: bodyStreamFrom(fetchFn, redact),
          teeFor,
        })
      : await readStationRegistry(target, {
          decoder,
          label,
          ...(init ? { init } : {}),
          fetchFn,
          teeFor,
        });
    cache.set(key, { data, fetchedAt: now(), triedAt: now() });
    return data;
  } catch (err) {
    coreLog.warn(
      `[ingest] ${decoder} load failed for ${feed.id} (${role}):`,
      err instanceof Error ? redact(err.message) : err,
    );
    return cached?.data;
  }
}
