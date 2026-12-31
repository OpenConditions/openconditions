import type { CatalogFeed, FeedEndpoint, FetchFn } from "./catalog/types.js";
import { fetchGeofa } from "./fetch-geofa.js";
import type { FetchResult, FetchState } from "./fetch-types.js";

/**
 * CMS verification has a finite lifetime even when an intermediary supplies
 * a successful response. Keep this policy local to the accepted CMS scope.
 */
export function createCaltransCmsTracker(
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
      throw new Error(`Caltrans transport freshness: ${reason}`);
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
      throw new Error("Caltrans transport freshness: expired during acquisition");
    result.publicationExpiresAt = new Date(expires).toISOString();
  };
  return { fetchFn, stampExpiry };
}

/**
 * Fetches a GeoFA endpoint under its qualification policy with process-local
 * daily failure backoff keyed by feed and reviewed generation hash.
 */
export async function fetchEndpointGeofa(
  feed: CatalogFeed,
  endpoint: FeedEndpoint,
  urls: string[],
  state: FetchState,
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
  const retry = state.geofaRetry?.get(feed.id);
  if (sha256 && retry?.sha256 === sha256 && at < retry.at)
    throw new Error("GeoFA: daily failure backoff active");
  let pages: Awaited<ReturnType<typeof fetchGeofa>>;
  try {
    pages = await fetchGeofa(url, endpoint.geofa, fetchFn);
    caller?.throwIfAborted();
  } catch (error) {
    caller?.throwIfAborted();
    if (sha256) {
      state.geofaRetry ??= new Map();
      state.geofaRetry.set(feed.id, { sha256, at: at + 86400000 });
    }
    throw error;
  }
  state.geofaRetry?.delete(feed.id);
  return {
    status: "fetched",
    accept: () => {},
    ...pages,
    bodyFreshness: "acquired",
    validatedAtNetwork: true,
    partitions: { succeeded: 1, failed: 0, total: 1 },
  };
}
