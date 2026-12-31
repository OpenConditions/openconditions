import type { CatalogFeed, FeedEndpoint, FetchFn } from "./catalog/types.js";
import { fetchGeofa } from "./fetch-geofa.js";
import { abortable, fetchOne } from "./fetch-transport.js";
import type { FetchResult, FetchState } from "./fetch-types.js";
import type { ProviderAccounts } from "./provider-account.js";
import { SMN_INDEX, smnLinks } from "./smn-rss.js";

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
 * Fetches an SMN RSS index and its linked CAP alerts under a shared 120 s
 * deadline and byte budget, staging conditional validators until acceptance.
 */
export async function fetchSmnRss(
  feed: CatalogFeed,
  role: string,
  kind: NonNullable<FeedEndpoint["smnRss"]>,
  state: FetchState,
  at: number,
  fetchFn: FetchFn,
  redact: (s: string) => string,
  caller?: AbortSignal,
): Promise<FetchResult> {
  if (feed.domain !== "hazards" || feed.format !== "cap" || role !== "alerts" || feed.snapshot)
    throw new Error("SMN: requires rolling hazards CAP alerts without snapshot authority");
  // Stage validators: a failed child or refused publication must not advance them.
  const prefix = `${feed.id}#${role}\0`;
  const staged: FetchState | undefined =
    feed.rawRetention === "none"
      ? undefined
      : {
          ...state,
          conditional: new Map(
            [...state.conditional]
              .filter(([key]) => key.startsWith(prefix))
              .map(([key, value]) => [key.slice(prefix.length), value]),
          ),
        };
  const deadline = Date.now() + 120000;
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
  const timeoutError = new Error("SMN: acquisition time budget exceeded");
  const timer = setTimeout(() => controller.abort(timeoutError), 120000).unref();
  const checkDeadline = () => {
    if (Date.now() >= deadline) controller.abort(timeoutError);
    signal.throwIfAborted();
  };
  const acquire = async (url: string) => {
    checkDeadline();
    const result = await abortable(
      fetchOne(url, fetchFn, { redirect: "error", signal }, staged, true, redact),
      signal,
    );
    checkDeadline();
    return result;
  };
  try {
    const index = await acquire(SMN_INDEX[kind]);
    const links = smnLinks(index.buffer, kind, at);
    if (kind === "acp" && links.length > 0)
      throw new Error("SMN: active ACP payloads require qualification");
    const children: Awaited<ReturnType<typeof fetchOne>>[] = [];
    let bytes = index.buffer.length;
    // Serial requests respect the shared feed pacer and bound provider fan-out.
    for (const url of links) {
      const child = await acquire(url);
      bytes += child.buffer.length;
      if (child.buffer.length > 1024 * 1024 || bytes > 16 * 1024 * 1024)
        throw new Error("SMN: CAP byte budget exceeded");
      children.push(child);
    }
    checkDeadline();
    return {
      status: "fetched",
      validatedAtNetwork: true,
      bodyFreshness: index.changed && children.every((c) => c.changed) ? "acquired" : "held",
      smnRetrieval: children.map((c) => ({
        ...c.payload,
        headers: Object.fromEntries(c.headers),
        changed: c.changed,
      })),
      buffers: children.map((c) => c.buffer),
      urls: links,
      payloads: [index.payload, ...children.map((c) => c.payload)],
      responses: [index.buffer, ...children.map((c) => c.buffer)],
      partitions: { succeeded: links.length + 1, failed: 0, total: links.length + 1 },
      accept: () => {
        if (!staged) return;
        for (const key of state.conditional.keys())
          if (key.startsWith(prefix)) state.conditional.delete(key);
        for (const url of [SMN_INDEX[kind], ...links]) {
          const value = staged.conditional.get(url);
          if (value) state.conditional.set(prefix + url, value);
        }
      },
    };
  } finally {
    clearTimeout(timer);
    controller.abort(timeoutError);
  }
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
