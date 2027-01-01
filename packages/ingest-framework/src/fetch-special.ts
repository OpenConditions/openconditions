import type { CatalogFeed, FeedEndpoint, FetchFn } from "./catalog/types.js";
import { fetchGeofa } from "./fetch-geofa.js";
import type { FetchResult } from "./fetch-types.js";
import type { ProviderAccounts } from "./provider-account.js";

/**
 * For records that may be shown no longer than the answer they came in counts
 * as fresh: an intermediary's successful response may be old already, so the
 * answers' own `Age` and `Date` bound the feed's freshness window.
 */
export function createHttpFreshness(
  feed: CatalogFeed,
  baseFetch: FetchFn,
  at: number,
): { fetchFn: FetchFn; stampExpiry: (result: FetchResult) => void } {
  const started = performance.now();
  const lifetime = (feed.freshnessWindowSec ?? 900) * 1000;
  let expires = at + lifetime;
  const fetchFn: FetchFn = async (url, init) => {
    const requestAt = at + performance.now() - started;
    const headers = new Headers(init?.headers);
    headers.set("Cache-Control", "no-cache");
    const response = await baseFetch(url, { ...init, headers, cache: "no-cache" });
    // Conditional validation keeps the established no-renewal path. It does
    // not turn a held body into a newly verified display.
    if (!response.ok) return response;
    function rejectFreshness(reason: string): never {
      void response.body?.cancel().catch(() => {});
      throw new Error(`HTTP freshness: ${reason}`);
    }
    const age = response.headers.get("age");
    const date = response.headers.get("date");
    if (age !== null) {
      if (!/^\d+$/.test(age) || !Number.isSafeInteger(Number(age)))
        rejectFreshness("malformed Age");
      // Age plus response delay (RFC 9111): anchor at request start, so
      // network/body time cannot grant extra verification lifetime.
      expires = Math.min(expires, requestAt + lifetime - Number(age) * 1000);
    }
    if (date !== null) {
      const instant = Date.parse(date);
      if (!Number.isFinite(instant) || new Date(instant).toUTCString() !== date)
        rejectFreshness("malformed Date");
      // Future server clocks never extend the local lifetime. Last-Modified
      // and ETags are deliberately absent from this calculation.
      expires = Math.min(expires, instant + lifetime);
    }
    if (expires <= at + performance.now() - started) rejectFreshness("stale response");
    return response;
  };
  const stampExpiry = (result: FetchResult): void => {
    if (result.status !== "fetched" && result.status !== "partial") return;
    if (expires <= at + performance.now() - started)
      throw new Error("HTTP freshness: expired during acquisition");
    result.publicationExpiresAt = new Date(expires).toISOString();
  };
  return { fetchFn, stampExpiry };
}

/**
 * Fetches a GeoFA endpoint under its qualification policy. A publication that
 * failed is left alone for a day, across restarts too, unless the reviewed
 * generation changes.
 */
export async function fetchEndpointGeofa(
  feed: CatalogFeed,
  endpoint: FeedEndpoint,
  urls: string[],
  accounts: ProviderAccounts,
  at: number,
  fetchFn: FetchFn,
  caller?: AbortSignal,
): Promise<FetchResult> {
  if (!endpoint.geofa) throw new Error("GeoFA: acquisition qualification policy required");
  const [url] = urls;
  if (urls.length !== 1 || url === undefined) throw new Error("GeoFA: one qualified URL required");
  const sha256 =
    endpoint.geofa.qualification?.sha256 ??
    (endpoint.geofa.nonWithdrawing ? "non-withdrawing" : undefined);
  const account = sha256 === undefined ? undefined : accounts(`${feed.id}#${sha256}`);
  const { notBefore, failures } = (await account?.read()) ?? { notBefore: 0, failures: 0 };
  if (at < notBefore) throw new Error("GeoFA: daily failure backoff active");
  let pages: Awaited<ReturnType<typeof fetchGeofa>>;
  try {
    pages = await fetchGeofa(feed.id, url, endpoint.geofa, fetchFn);
    caller?.throwIfAborted();
  } catch (error) {
    caller?.throwIfAborted();
    await account?.pause(at + 86400000, failures + 1);
    throw error;
  }
  if (failures > 0) await account?.pause(0, 0);
  return {
    status: "fetched",
    accept: () => {},
    ...pages,
    bodyFreshness: "acquired",
    validatedAtNetwork: true,
    partitions: { succeeded: 1, failed: 0, total: 1 },
  };
}
