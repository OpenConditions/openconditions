import { coreLog } from "@openconditions/core";
import type { Cell } from "./catalog/cells.js";
import type { CredentialValues } from "./catalog/credentials.js";
import { feedEndpoint, referencesCredential, resolveFeedTemplate } from "./catalog/templates.js";
import type { CatalogFeed, FeedEndpoint, FetchFn } from "./catalog/types.js";
import { digestPayload, type PayloadDigest } from "./digest.js";
import { boundedGunzip, maxFeedBytes } from "./egress.js";
import { statedMore } from "./fetch-stated.js";
import type { FetchState, ItemsFetch, Pacer } from "./fetch-types.js";
import { decodedFromGzip, heldBuffer, holdPayload } from "./held.js";
import { utcInstant } from "./instants.js";
import { redactUrl } from "./redact.js";

const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

/** Max sub-feed fetches in flight when fanning out a resolved catalog URL set. */
export const FANOUT_CONCURRENCY = 8;

const MINUTE_MS = 60_000;

/** Waits before asking a refused page again when the publisher names no time; one retry each. */
const REFUSED_WAITS_MS = [30_000, 60_000, 120_000, 240_000];
/** A publisher asking for a longer wait than this ends the fetch instead. */
const MAX_REFUSED_WAIT_MS = 300_000;
/** The longest one page sequence waits on refusals, over all its pages. */
const REFUSED_WAIT_BUDGET_MS = 600_000;
/** No `Retry-After` holds a feed off for longer: a mistaken date must not end it. */
const MAX_HOLD_MS = 24 * 60 * MINUTE_MS;

/** Ceiling on a single feed's decompressed bytes; matches the guard's byte cap. */
export const MAX_DECOMPRESSED_BYTES = maxFeedBytes();

const EMPTY_BUFFER = Buffer.alloc(0);

/** Bound waits as well as I/O; always detach the listener when either settles. */
export function abortable<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
    if (signal.aborted) {
      signal.removeEventListener("abort", abort);
      abort();
    }
  });
}

async function responseBytes(res: Response, signal?: AbortSignal | null): Promise<Buffer> {
  if (!signal || !res.body) return Buffer.from(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  const cancel = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) cancel();
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      signal.throwIfAborted();
      if (done) break;
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

/**
 * Wraps a feed's fetch so its requests start at most `perMinute` times in any
 * 60 s window: every request of the feed, whatever role or poll it belongs
 * to, takes a turn in one queue and waits until the oldest start in the
 * window has left it. Starts are spaced, not refused, so a fan-out or a
 * page sequence finishes at the rate the publisher allows.
 */
export function pacedFetch(
  pacer: Pacer,
  perMinute: number,
  fetchFn: FetchFn,
  outerSignal?: AbortSignal,
): FetchFn {
  return (async (...args: Parameters<FetchFn>) => {
    const signal =
      outerSignal && args[1]?.signal
        ? AbortSignal.any([outerSignal, args[1].signal])
        : (outerSignal ?? args[1]?.signal);
    const wait = async () => {
      signal?.throwIfAborted();
      const prune = () => {
        pacer.starts = pacer.starts.filter((t) => t > Date.now() - MINUTE_MS);
      };
      prune();
      // A lower limit may need several starts under the old rate to expire.
      while (pacer.starts.length >= perMinute) {
        const oldest = pacer.starts[pacer.starts.length - perMinute] ?? 0;
        const delay = Math.max(0, oldest + MINUTE_MS - Date.now());
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await abortable(
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, delay).unref();
            }),
            signal,
          );
        } finally {
          clearTimeout(timer);
        }
        prune();
      }
      signal?.throwIfAborted();
      pacer.starts.push(Date.now());
    };
    const mine = pacer.turn.then(wait);
    pacer.turn = mine.catch(() => {});
    await abortable(mine, signal);
    signal?.throwIfAborted();
    return fetchFn(...args);
  }) as FetchFn;
}

/** The wait a response's `Retry-After` (seconds or an HTTP date) asks for. */
function retryAfterMs(res: Response): number | undefined {
  const header = res.headers.get("retry-after")?.trim();
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const until = Date.parse(header);
  return Number.isNaN(until) ? undefined : Math.max(0, until - Date.now());
}

/**
 * Wraps one role's fetch so a publisher that refused a request is left alone
 * until the time it named, or a growing delay when it named none. That time is
 * kept in `refusedUntil`, so the feed's next role and next poll hold off too.
 * A request waits for it, or fails unsent when the wait is longer than a poll
 * should hold.
 *
 * With `replay`, for a page sequence, a refused GET (429, or 503 with a
 * `Retry-After`) is then asked again: failing on it would drop every page
 * already read and start over at the first, spending the publisher's budget
 * without ever reaching the last. Any other method is never sent twice. The
 * last refusal is returned as is. The role's requests share one waiting
 * budget, so a publisher refusing page after page cannot hold the poll for
 * hours. Without `replay`, answers pass through and record nothing.
 */
export function patientFetch(
  fetchFn: FetchFn,
  feedId: string,
  refusedUntil: Map<string, number>,
  { replay, signal: outerSignal }: { replay: boolean; signal?: AbortSignal | undefined },
): FetchFn {
  let budget = REFUSED_WAIT_BUDGET_MS;
  const waitable = (ms: number) => ms <= Math.min(MAX_REFUSED_WAIT_MS, budget);

  /** Waits until the publisher may be asked again. */
  async function holdOff(key: string, signal?: AbortSignal | null): Promise<void> {
    let until = refusedUntil.get(key);
    while (until !== undefined && until > Date.now()) {
      const delay = until - Date.now();
      if (!waitable(delay)) {
        throw new Error(
          `not asked: the publisher refused an earlier request until ${new Date(until).toISOString()}`,
        );
      }
      budget -= delay;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await abortable(
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, delay).unref();
          }),
          signal,
        );
      } finally {
        clearTimeout(timer);
      }
      until = refusedUntil.get(key);
    }
    refusedUntil.delete(key);
  }

  return (async (...args: Parameters<FetchFn>) => {
    const [input, init] = args;
    const request = input instanceof Request ? input : undefined;
    const signal = outerSignal ?? init?.signal ?? request?.signal;
    const key = `${feedId}\0${new URL(request?.url ?? String(input)).origin}`;
    const isGet = (init?.method ?? request?.method ?? "GET").toUpperCase() === "GET";
    for (let attempt = 0; ; attempt++) {
      await holdOff(key, signal);
      const res = await fetchFn(...args);
      const asked = retryAfterMs(res);
      if (!replay || (res.status !== 429 && !(res.status === 503 && asked !== undefined))) {
        return res;
      }
      const fallback = REFUSED_WAITS_MS[attempt] ?? MAX_REFUSED_WAIT_MS;
      // "Retry-After: 0" still waits: the publisher has just refused.
      const delay = Math.min(MAX_HOLD_MS, Math.max(1000, asked ?? fallback));
      refusedUntil.set(key, Math.max(refusedUntil.get(key) ?? 0, Date.now() + delay));
      if (!isGet || attempt >= REFUSED_WAITS_MS.length || !waitable(delay)) return res;
      void res.body?.cancel().catch(() => {});
    }
  }) as FetchFn;
}

/**
 * The endpoint's URLs asking for the changes since `since` through its
 * `changesSince` parameter, at whole seconds; as they are without either.
 */
export function withChangesSince(
  urls: readonly string[],
  endpoint: Pick<FeedEndpoint, "changesSince">,
  since: number | undefined,
): string[] {
  const param = endpoint.changesSince?.param;
  if (param === undefined || since === undefined) return [...urls];
  return urls.map((url) => askedSince(url, param, since));
}

/** `url` with `param` set to the instant `since` (epoch ms), in whole seconds rounded down. */
export function askedSince(url: string, param: string, since: number): string {
  const asked = new URL(url);
  asked.searchParams.set(param, utcInstant(new Date(Math.floor(since / 1000) * 1000)));
  return asked.toString();
}

/** Diagnostic coercion must not turn a tolerated fetch failure into a failed batch. */
export function fetchErrorText(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return "fetch failed (diagnostic unavailable)";
  }
}

function isGzip(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === GZIP_MAGIC_0 && buf[1] === GZIP_MAGIC_1;
}

/**
 * An HTML page served where data was expected — a sign-in wall or error page
 * from a portal that answered 200.
 *
 * Matched on an actual HTML signature. This used to test for a leading '<',
 * which was safe only while the fan-out carried JSON alone: the first XML feed
 * routed through it had every sub-feed rejected as an error page, losing the
 * whole publisher on the very path meant to survive partial failure. A JSON
 * feed handed XML still fails — at the parser, where the message names the
 * real problem instead of misreporting it as HTML.
 */
export function looksLikeHtml(buf: Buffer): boolean {
  const head = buf
    .subarray(0, 256)
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (head.startsWith("<?xml")) return false;
  return /^<(!doctype\s+html|html[\s>])/i.test(head);
}

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    url: string,
  ) {
    super(`HTTP ${status} fetching ${url}`);
  }
}

// Do not retry policy denials, invalid URLs or malformed responses on a public host.
const OVERPASS_CONNECTION_ERRORS = new Set([
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function retryOverpass(error: unknown): boolean {
  if (error instanceof HttpStatusError)
    return error.status === 429 || (error.status >= 500 && error.status < 600);
  if (!(error instanceof Error)) return false;
  const cause = (error.cause ?? error) as NodeJS.ErrnoException;
  return (
    error.name === "TimeoutError" ||
    error.message.startsWith("fetch timed out after ") ||
    error.message.startsWith("No DNS records for ") ||
    OVERPASS_CONNECTION_ERRORS.has(cause.code ?? "")
  );
}

/** One answer per query. A refusal, egress denial or invalid answer ends the chain. */
export async function fetchOverpass(
  urls: readonly string[] | string,
  fetchFn: typeof fetch,
  init: RequestInit,
  redact?: (s: string) => string,
) {
  const targets = typeof urls === "string" ? [urls] : urls;
  for (const [index, url] of targets.entries()) {
    try {
      return { url, ...(await fetchOne(url, fetchFn, init, undefined, false, redact)) };
    } catch (error) {
      if (index === targets.length - 1 || init.signal?.aborted || !retryOverpass(error))
        throw error;
    }
  }
  throw new Error("No Overpass interpreter configured");
}

type FetchAnswer = { changed: boolean; buffer: Buffer; payload: PayloadDigest; headers: Headers };
type ReadCached = () => Promise<FetchAnswer>;

/** Individual callers, including SMN, always need the answer's bytes immediately. */
export async function fetchOne(...args: Parameters<typeof fetchOrDefer>): Promise<FetchAnswer> {
  const answer = await fetchOrDefer(...args);
  return typeof answer === "function" ? answer() : answer;
}

async function fetchOrDefer(
  url: string,
  fetchFn: typeof fetch,
  init?: RequestInit,
  state?: FetchState,
  cacheBody = false,
  redact: (s: string) => string = (s) => s,
): Promise<FetchAnswer | ReadCached> {
  const prior = state?.conditional.get(url);
  const headers = new Headers(init?.headers);
  if (prior?.etag) headers.set("If-None-Match", prior.etag);
  if (prior?.lastModified) headers.set("If-Modified-Since", prior.lastModified);

  init?.signal?.throwIfAborted();
  const res = await fetchFn(url, { ...init, headers });
  if (res.status === 304 && prior) {
    // Capture the entry that supplied this request's validators. A concurrent
    // 200 for the same URL can replace it before the batch needs these bytes.
    return async () => {
      const buffer = prior.body === undefined ? EMPTY_BUFFER : await heldBuffer(prior.body);
      return {
        changed: false,
        buffer,
        payload: prior.payload ?? digestPayload(redact(redactUrl(url)), buffer),
        headers: res.headers,
      };
    };
  }
  if (!res.ok) {
    // `redact` (the feed's own secret values) runs after `redactUrl` (query
    // values) so a credential duplicated into the URL PATH — e.g. Mobilithek's
    // subscription id — is also scrubbed, not just its query-string copy.
    void res.body?.cancel().catch(() => {});
    throw new HttpStatusError(res.status, redact(redactUrl(url)));
  }
  const raw = await responseBytes(res, init?.signal);
  const buffer = isGzip(raw)
    ? decodedFromGzip(await boundedGunzip(raw, MAX_DECOMPRESSED_BYTES), raw)
    : raw;
  // The digest travels further than this function (poll records, raw index):
  // it carries the URL with credentials scrubbed, never the live one.
  const payload = digestPayload(redact(redactUrl(url)), buffer);
  if (state) {
    state.conditional.set(url, {
      etag: res.headers.get("etag") ?? undefined,
      lastModified: res.headers.get("last-modified") ?? undefined,
      body: cacheBody ? await holdPayload(buffer) : undefined,
      payload: cacheBody ? payload : undefined,
    });
  }
  return { changed: true, buffer, payload, headers: res.headers };
}

/** Build the RequestInit for an endpoint: method, body and headers, their `${field}`s filled. */
export function requestInit(
  feed: CatalogFeed,
  role: string,
  credentials: CredentialValues,
  cell?: Cell,
  at?: number,
): RequestInit | undefined {
  const endpoint = feedEndpoint(feed, role);
  const headers = endpoint.headers
    ? Object.fromEntries(
        Object.entries(endpoint.headers).map(([k, v]) => [
          k,
          resolveFeedTemplate(feed, v, credentials, cell, at),
        ]),
      )
    : undefined;
  if (endpoint.method !== "POST") return headers ? { headers } : undefined;
  return {
    method: "POST",
    body:
      endpoint.body !== undefined
        ? resolveFeedTemplate(feed, endpoint.body, credentials, cell, at)
        : undefined,
    headers,
  };
}

/**
 * The request init of a followed URL: a GET carrying the endpoint's headers
 * that name no credential. A header that does (`"X-Key": "${key}"`) is dropped,
 * so a secret never reaches the second host.
 */
export function followedInit(
  feed: CatalogFeed,
  role: string,
  credentials: CredentialValues,
  cell?: Cell,
  at?: number,
): RequestInit | undefined {
  const entries = Object.entries(feedEndpoint(feed, role).headers ?? {})
    .filter(([, template]) => !referencesCredential(template))
    .map(([name, template]) => [name, resolveFeedTemplate(feed, template, credentials, cell, at)]);
  return entries.length > 0 ? { headers: Object.fromEntries(entries) } : undefined;
}

/**
 * Rejects sparse URL arrays or undefined slots before any worker is dispatched
 * so missing URLs never silently turn into skipped requests or zero-failure batches.
 */
export function assertDenseUrls(urls: readonly string[]): void {
  for (let i = 0; i < urls.length; i++) {
    if (!(i in urls) || urls[i] === undefined) {
      throw new Error(`missing URL at index ${i}`);
    }
  }
}

/** Dispatch dense URL lists with one shared cursor. Strict batches cancel siblings on failure. */
async function forEachUrl(
  urls: readonly string[],
  visit: (url: string, index: number) => Promise<void>,
  signal?: AbortSignal | null,
  batch?: AbortController,
): Promise<void> {
  assertDenseUrls(urls);
  let cursor = 0;
  async function worker(): Promise<void> {
    try {
      while (cursor < urls.length && !signal?.aborted) {
        const i = cursor++;
        const url = urls[i];
        if (url === undefined) throw new Error(`missing URL at index ${i}`);
        await visit(url, i);
      }
    } catch (error) {
      batch?.abort(error);
      throw error;
    }
  }
  await Promise.all(Array.from({ length: Math.min(FANOUT_CONCURRENCY, urls.length) }, worker));
}

/**
 * Fetch a tolerant URL set, logging individual failures and throwing if all fail.
 * Report failures and totals so an incomplete snapshot cannot erase last-good
 * rows for missing partitions. The ingest service's run-fetch policy can fill
 * eligible static partitions with held answers and rejects other partial snapshots.
 */
export async function fetchFanout(
  urls: string[],
  fetchFn: typeof fetch,
  redact: (s: string) => string = (s) => s,
  // The endpoint's own RequestInit — its headers, and a POST method/body
  // where it has them. The static path has always sent these; the fan-out
  // dropped them, so a feed quietly lost its headers by being fanned out.
  init?: RequestInit,
  // The role is a directory listing another role walks: an HTML page is its data.
  html = false,
): Promise<ItemsFetch> {
  const out: Buffer[] = [];
  const answered: string[] = [];
  const payloads: PayloadDigest[] = [];
  const doubts = new Set<string>();
  const failed = new Set<string>();
  const absent: string[] = [];
  let failures = 0;
  await forEachUrl(
    urls,
    async (url) => {
      try {
        const { buffer, payload, headers } = await fetchOne(
          url,
          fetchFn,
          init,
          undefined,
          false,
          redact,
        );
        if (!html && looksLikeHtml(buffer)) {
          throw new Error("returned an HTML page, not feed data");
        }
        const more = statedMore(url, buffer, headers);
        if (more !== undefined) doubts.add(more);
        out.push(buffer);
        answered.push(url);
        payloads.push(payload);
      } catch (err) {
        init?.signal?.throwIfAborted();
        failures++;
        failed.add(url);
        if (err instanceof HttpStatusError && [404, 410].includes(err.status)) absent.push(url);
        coreLog.warn(
          `[ingest] sub-feed fetch failed (${redact(redactUrl(url))}):`,
          redact(fetchErrorText(err)),
        );
      }
    },
    init?.signal,
  );
  init?.signal?.throwIfAborted();

  if (urls.length > 0 && out.length === 0) {
    throw new Error(`all ${urls.length} sub-feeds failed (${failures} failures)`);
  }
  return {
    buffers: out,
    urls: answered,
    payloads,
    failures,
    total: urls.length,
    ...(doubts.size > 0 ? { incomplete: [...doubts].join("; ") } : {}),
    ...(failures > 0 ? { failedUrls: urls.filter((url) => failed.has(url)) } : {}),
    ...(absent.length > 0 ? { absentUrls: absent } : {}),
  };
}

/**
 * Fetches every url with bounded concurrency, preserving order, threading the
 * conditional-GET `state` through each request. Unlike the tolerant catalog
 * fan-out, a single failure rejects the whole batch (matching the prior
 * Promise.all semantics for static feed URL sets). Returns an empty array
 * when every URL replied 304, or one answer per URL for a full parse;
 * with `deliverHeld`, the held bodies of an unchanged set as well.
 */
export async function fetchAllBounded(
  urls: string[],
  fetchFn: typeof fetch,
  init: RequestInit | undefined,
  state: FetchState | undefined,
  cacheBody: boolean,
  redact: (s: string) => string = (s) => s,
  callerSignal = init?.signal,
  deliverHeld = false,
): Promise<FetchAnswer[]> {
  const batch = urls.length > 1 ? new AbortController() : undefined;
  const signal =
    batch && callerSignal
      ? AbortSignal.any([batch.signal, callerSignal])
      : (batch?.signal ?? callerSignal);
  // Pass caller cancellation through body reads, even for an unguarded
  // transport. A batch-only signal can use the guard's fast arrayBuffer path.
  const send: typeof fetch =
    batch && !callerSignal
      ? (url, options) => fetchFn(url, { ...options, signal: batch.signal })
      : fetchFn;
  const request = callerSignal ? { ...init, signal } : init;
  const out = new Array<FetchAnswer>(urls.length);
  const cached: { index: number; read: ReadCached }[] = [];
  async function collect() {
    await forEachUrl(
      urls,
      async (url, i) => {
        const answer = await fetchOrDefer(url, send, request, state, cacheBody, redact);
        if (typeof answer === "function") cached.push({ index: i, read: answer });
        else out[i] = answer;
      },
      signal,
      batch,
    );
    if (cached.length === urls.length && !deliverHeld) return [];
    // Only a mixed batch, or another reader, needs the held bodies. Bound inflations just like requests.
    for (let start = 0; start < cached.length; start += FANOUT_CONCURRENCY) {
      signal?.throwIfAborted();
      await Promise.all(
        cached.slice(start, start + FANOUT_CONCURRENCY).map(async ({ index, read }) => {
          out[index] = await read();
        }),
      );
    }
    return out;
  }
  // Only the caller can interrupt collection. Let the failing worker supply
  // the original rejection, even when abort(undefined) creates an AbortError.
  return abortable(collect(), callerSignal);
}
