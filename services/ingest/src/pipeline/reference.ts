import { createHash } from "node:crypto";
import { coreLog } from "@openconditions/core/server";
import {
  type CatalogFeed,
  type CredentialValues,
  type FetchFn,
  feedEndpoint,
  feedSecretValues,
  NO_CREDENTIALS,
  redactSecrets,
  redactUrl,
  resolveEndpointUrls,
  resolveFeedTemplate,
} from "@openconditions/ingest-framework";
import { WorkSuperseded } from "../authority/superseded.js";
import { type Compiled, decode, importerOf } from "../importers/decode.js";
import { importers } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";
import { digestOnlyTee, type StreamTeeFactory } from "../raw/stream-tee.js";
import { bodyStreamFrom } from "./body-stream.js";
import { resolveMobilithekReference } from "./mobilithek-reference.js";
import { withStreamRetry } from "./stream-retry.js";
import { throughTee } from "./teed-body.js";

interface CacheEntry {
  table: Compiled;
  fetchedAt: number;
  /** When a load was last started, also one that failed. */
  triedAt: number;
  /** A payload named something the table does not hold. */
  outdated?: true;
}

/**
 * The shortest time between two loads of a table a payload found outdated. A
 * publisher whose two documents disagree for hours must not have its table
 * downloaded on every poll.
 */
const OUTDATED_RELOAD_MS = 15 * 60_000;

/**
 * Compiled reference tables by what they were made from. The host holds bytes
 * only its readers can read: decoding and keeping them is a child's work.
 */
const cache = new Map<string, CacheEntry>();

/** The entry each feed's role was last served from, where a payload may call it outdated. */
const served = new Map<string, string>();

/** Clears the in-process reference cache (used by tests). */
export function clearReferenceCaches(): void {
  cache.clear();
  served.clear();
}

/**
 * What names a table in the cache: the request that fetches it, the headers
 * choosing its representation included, its decoder and the artifact that
 * decoder belongs to. Not the feed, so two feeds sharing a site table hold one
 * copy of it. Hashed, since a request may carry a credential.
 */
function cacheKey(
  importer: string,
  decoder: string,
  gzip: boolean,
  target: unknown,
  headers: unknown,
): string {
  return createHash("sha256")
    .update(JSON.stringify([importer, decoder, gzip, target, headers ?? null]))
    .digest("hex");
}

/**
 * Has the next poll load a reference endpoint again although its cadence is
 * not up, because a payload names something its table does not hold.
 */
export function referenceOutdated(feed: Pick<CatalogFeed, "id">, role: string): void {
  const entry = cache.get(served.get(`${feed.id}\0${role}`) ?? "");
  if (entry) entry.outdated = true;
}

/** The endpoint's request headers, their `${field}`s filled; undefined when it declares none. */
function requestInit(
  feed: CatalogFeed,
  role: string,
  credentials: CredentialValues,
): RequestInit | undefined {
  const headers = feedEndpoint(feed, role).headers;
  if (!headers) return undefined;
  return {
    headers: Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k, resolveFeedTemplate(feed, v, credentials)]),
    ),
  };
}

/**
 * Loads one reference endpoint of a feed (a site table, a station registry)
 * with the decoder it names, cached in-process for the endpoint's
 * `cadenceSec`, so a large table is not refetched on every poll. A table a
 * payload found outdated ({@link referenceOutdated}) is loaded earlier. A `url`
 * endpoint is fetched as written; a Mobilithek `reference` endpoint resolves,
 * each time it is due, to the latest file of its offer. Every request goes
 * through `fetchFn`, the poll's guarded fetch, and the body through the tee,
 * which archives it as a raw reference payload when the poll keeps any, to the
 * reader as it arrives: NDW's 362 MB site table is never held whole. A
 * connection that drops on the way is tried again from the start.
 *
 * Otherwise never throws. Returns undefined when the URL names a credential that is not
 * set (a dormant table), or when loading fails with nothing cached; a later
 * failure with a warm cache returns the last good table, so a transient outage
 * never strips geometry mid-run.
 *
 * The table outlives the poll, so it is kept only while `permitted` says that
 * the poll still has its authority. One that lost it on the way rejects with
 * {@link WorkSuperseded}: what it fetched serves neither this poll nor another.
 */
export async function loadReference(
  feed: CatalogFeed,
  role: string,
  fetchFn: FetchFn,
  now: () => number = Date.now,
  teeFor: StreamTeeFactory = digestOnlyTee,
  credentials: CredentialValues = NO_CREDENTIALS,
  runner: ImporterRunner = importers(),
  permitted: () => Promise<void> = async () => {},
): Promise<Compiled | undefined> {
  const endpoint = feedEndpoint(feed, role);
  const { decoder, reference, gzip = false } = endpoint;
  if (decoder === undefined) throw new Error(`feed ${feed.id}: endpoint ${role} has no decoder`);

  // Scrubs the feed's own secret values out of anything logged or archived:
  // the URL itself, and any error message that embeds it.
  const secrets = feedSecretValues(feed, credentials);
  const redact = (s: string) => redactSecrets(redactUrl(s), secrets);
  let cached: CacheEntry | undefined;
  try {
    let url: string | undefined;
    if (reference === undefined) {
      try {
        [url] = resolveEndpointUrls(feed, role, credentials);
      } catch {
        return undefined;
      }
      if (url === undefined) return undefined;
    }
    const init = requestInit(feed, role, credentials);
    const importer = await importerOf(runner, feed);
    const key = cacheKey(importer, decoder, gzip, reference ?? url, init?.headers);
    served.set(`${feed.id}\0${role}`, key);
    cached = cache.get(key);
    if (cached) {
      const early = cached.outdated && now() - cached.triedAt >= OUTDATED_RELOAD_MS;
      if (now() - cached.fetchedAt < endpoint.cadenceSec * 1000 && !early) return cached.table;
      cached.triedAt = now();
    }

    const target =
      reference === undefined ? url : await resolveMobilithekReference(reference, fetchFn);
    if (target === undefined) return undefined;
    const label = redact(target);
    const open = bodyStreamFrom(fetchFn, redact);
    const { result } = await withStreamRetry(
      // The tee opens before the download starts: a stream that errors while the
      // tee is still being opened would have no listener yet.
      async () =>
        throughTee(
          await teeFor(label),
          () => open(target, init),
          gzip,
          (chunks) =>
            decode(runner, {
              feed,
              mode: "reference",
              facts: { fetchedAt: new Date(now()).toISOString() },
              table: { role, decoder },
              document: { body: chunks, gzip: false, url: label },
            }),
        ),
      `${label} ${decoder}`,
    );
    const table = result.reference;
    if (table === undefined) throw new Error("the reader returned no table");
    await permitted();
    cache.set(key, { table, fetchedAt: now(), triedAt: now() });
    return table;
  } catch (err) {
    if (err instanceof WorkSuperseded) throw err;
    coreLog.warn(
      `[ingest] ${decoder} load failed for ${feed.id} (${role}):`,
      err instanceof Error ? redact(err.message) : err,
    );
    return cached?.table;
  }
}
