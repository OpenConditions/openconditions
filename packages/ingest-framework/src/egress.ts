/**
 * SSRF + resource-limit egress guard for the ingest fetch path. Ported from
 * OpenMapX's validate-url + safe-download (OpenConditions' own core has none).
 * A URL that any feed fetches — baked-in, operator-mounted, remote-pulled, or a
 * catalog/discover result — must pass these checks before a socket opens.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { createGunzip } from "node:zlib";
import { Agent, fetch as undiciFetch } from "undici";
import { envInt } from "./env-number.js";
import { GUNZIP_CHUNK_BYTES } from "./held.js";
import { assertProviderMethod } from "./provider-policy.js";
import { redactUrl as redact } from "./redact.js";

const PRIVATE_HOST_RANGES: RegExp[] = [
  /^127\./,
  /^10\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^169\.254\./, // link-local incl. the 169.254.169.254 cloud-metadata IP
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, // 100.64.0.0/10 (CGNAT)
  /^::1$/,
  /^f[cd]/, // fc00::/7 unique-local
  /^fe[89ab]/i, // fe80::/10 link-local (2nd byte 0x80-0xbf: fe8/fe9/fea/feb)
];

/**
 * Throws unless `url` is a public http(s) URL. Rejects non-http(s) schemes,
 * `localhost`, and any host matching the private/loopback/link-local/CGNAT/ULA
 * denylist. Textual only — DNS resolution is checked separately by
 * {@link assertResolvesToPublicIp} to close the rebinding window.
 *
 * `allowedHosts` is an operator-configured set of trusted internal hostnames
 * (e.g. a self-hosted Overpass on the compose network) that bypass the
 * private-range denylist — the scheme check always applies. Empty by default,
 * so the guard is strict unless an operator explicitly opts a host in.
 */
export function assertPublicUrl(url: string, allowedHosts?: ReadonlySet<string>): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Only HTTP(S) URLs are allowed");
  }
  const raw = parsed.hostname;
  const host = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (allowedHosts?.has(host.toLowerCase())) return;
  if (host === "localhost" || host === "" || PRIVATE_HOST_RANGES.some((re) => re.test(host))) {
    throw new Error("URLs targeting internal/private addresses are not allowed");
  }
}

/** Non-throwing form of {@link assertPublicUrl}. */
export function isPublicUrl(url: string): boolean {
  try {
    assertPublicUrl(url);
    return true;
  } catch {
    return false;
  }
}

const PRIVATE_IPV4_RANGES: Array<[number, number]> = [
  [0x00000000, 0x00ffffff], // 0.0.0.0/8
  [0x0a000000, 0x0affffff], // 10.0.0.0/8
  [0x7f000000, 0x7fffffff], // 127.0.0.0/8
  [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 link-local
  [0xac100000, 0xac1fffff], // 172.16.0.0/12
  [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16
  [0xe0000000, 0xffffffff], // 224.0.0.0/4 + 240.0.0.0/4 (multicast, reserved)
  [0x64400000, 0x647fffff], // 100.64.0.0/10 (CGNAT)
];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = out * 256 + n;
  }
  return out >>> 0;
}

function isPrivateIpv4(address: number): boolean {
  return PRIVATE_IPV4_RANGES.some(([lo, hi]) => address >= lo && address <= hi);
}

function isPrivateIpv6(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  // fe80::/10 link-local: 2nd byte 0x80-0xbf, i.e. fe8/fe9/fea/feb.
  if (/^fe[89ab]/.test(lower)) return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped?.[1] !== undefined) {
    const ip = ipv4ToInt(mapped[1]);
    if (ip !== null && isPrivateIpv4(ip)) return true;
  }
  return false;
}

export type LookupAddress = { address: string; family: number };
export type LookupFn = (
  hostname: string,
  opts: { all: true; verbatim: true },
) => Promise<LookupAddress[]>;

const defaultLookup: LookupFn = (hostname, opts) =>
  dnsLookup(hostname, opts) as Promise<LookupAddress[]>;

/**
 * Resolves `hostname`, validates every returned address (rejecting private,
 * loopback, link-local, CGNAT, reserved, and IPv6 ULA/link-local), and RETURNS
 * the validated addresses so the caller can PIN the connection to one of them —
 * closing the DNS-rebinding TOCTOU where a second, independent resolution inside
 * the network stack could land the socket on a private address the check never
 * saw. `lookup` is injectable so tests can force a resolver result.
 */
export async function resolvePublicIps(
  hostname: string,
  lookup: LookupFn = defaultLookup,
  opts: { allowPrivate?: boolean } = {},
): Promise<LookupAddress[]> {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length) {
    throw new Error(`No DNS records for ${hostname}`);
  }
  // An operator-allowlisted host still resolves (so the connection can be pinned
  // to the returned address — no unchecked second lookup), but skips the
  // private-IP rejection. Trust is explicit and host-scoped, so there is no
  // rebinding gap: we allow the private address AND dial exactly it.
  if (opts.allowPrivate) return addresses;
  for (const { address, family } of addresses) {
    if (family === 4) {
      const int = ipv4ToInt(address);
      if (int === null || isPrivateIpv4(int)) {
        throw new Error(`Hostname ${hostname} resolves to private IP ${address}`);
      }
    } else if (family === 6) {
      if (isPrivateIpv6(address)) {
        throw new Error(`Hostname ${hostname} resolves to private IP ${address}`);
      }
    }
  }
  return addresses;
}

/**
 * Throwing-only form of {@link resolvePublicIps} that discards the addresses —
 * kept for callers that only need the validation, not the pinned result.
 */
export async function assertResolvesToPublicIp(
  hostname: string,
  lookup: LookupFn = defaultLookup,
): Promise<void> {
  await resolvePublicIps(hostname, lookup);
}

/** One request about to leave: a redirect hop or a token exchange is one of its own. */
export interface DispatchRequest {
  host: string;
  /** How long it may still take, its body included. */
  timeoutMs: number;
}

/**
 * Asked immediately before every request leaves, once its address is known.
 * Rejecting keeps it from being sent. What it returns is called when the
 * request certainly ended, with the response where there was one: its body was
 * read, or given up and the connection closed. It is not called for a request cut
 * off before its answer began, by its deadline or its caller, which the publisher
 * may still be working on. `receivedBytes` is what the answer's body took on the
 * wire where its length was declared, else what of it was read; absent where
 * the client cannot tell.
 */
export type DispatchGate = (request: DispatchRequest) => Promise<DispatchSettled>;
export type DispatchSettled = (
  response?: Pick<Response, "status" | "headers">,
  receivedBytes?: number,
) => void;

export interface FetchGuardOptions {
  /** What every request, redirect hops included, has to pass before it is sent. */
  dispatch?: DispatchGate;
  /** Exact local interpreters granted to this service, independent of the host allowlist. */
  osmQueryInterpreters?: ReadonlySet<string>;
  /** Max response-body bytes (declared + streamed). Aborts mid-stream when exceeded. */
  maxBytes: number;
  /** Total deadline for DNS, redirects, headers and response body consumption, without the wait for `dispatch`. */
  timeoutMs: number;
  /** Cap on redirect hops before giving up. */
  maxRedirects: number;
  /**
   * Operator-configured trusted internal hostnames (lowercased) that bypass the
   * private-IP rejection — every other check (scheme, redirect re-validation,
   * size/timeout caps) still applies, and a redirect to a NON-allowed host is
   * still rejected. Undefined/empty keeps the guard strict.
   */
  allowedHosts?: ReadonlySet<string>;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The request headers a redirect to another host keeps: none can carry a credential. */
export const CROSS_HOST_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-language",
  "content-type",
  "user-agent",
]);

/** The headers that describe a request body, dropped with it when a redirect turns the request into a GET. */
export const BODY_HEADERS: ReadonlySet<string> = new Set([
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
]);

/** Wait for an operation without letting an unresponsive DNS resolver or body outlive the deadline. */
export function withinDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // A request budget can abort synchronously while creating this promise.
    // Observe its rejection even though the caller already has the reason.
    void operation.catch(() => {});
    throw signal.reason;
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

/**
 * The time one request has, its body and redirects included. The wait for its
 * reservation is not the publisher's and is counted apart, within as much again.
 */
export function spentTime(budgetMs: number, late: (what: "fetch" | "reservation") => void) {
  let left = budgetMs;
  let since = performance.now();
  const arm = (ms: number, what: "fetch" | "reservation") => {
    const timer = setTimeout(() => late(what), ms);
    timer.unref();
    return timer;
  };
  let timer = arm(left, "fetch");
  return {
    /** Stops the clock, and returns what is left of it. */
    pause(): number {
      left = Math.max(0, left - (performance.now() - since));
      clearTimeout(timer);
      timer = arm(budgetMs, "reservation");
      return left;
    },
    resume(): void {
      clearTimeout(timer);
      since = performance.now();
      timer = arm(left, "fetch");
    },
    stop: () => clearTimeout(timer),
  };
}

/** Bound streamed bytes and retain the request deadline until consumption or cancellation. */
function capBody(
  res: Response,
  maxBytes: number,
  url: string,
  signal: AbortSignal,
  finish: (failed?: boolean, receivedBytes?: number) => void,
): Response {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`Content-Length ${declared} exceeds max ${maxBytes} for ${redact(url)}`);
  }
  if (!res.body) {
    finish();
    return res;
  }
  const reader = res.body.getReader();
  let seen = 0;
  let done = false;
  let abort: () => void;
  // The body is seen decoded; only its declared length says what an encoded one took.
  const encoded = res.headers.has("content-encoding") && declared > 0;
  const end = (failed = false) => {
    done = true;
    signal.removeEventListener("abort", abort);
    finish(failed, encoded && !failed ? declared : seen);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        if (done) return;
        controller.error(signal.reason);
        void reader.cancel(signal.reason).catch(() => {});
        end(true);
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    },
    async pull(controller) {
      try {
        const chunk = await withinDeadline(reader.read(), signal);
        if (done) return;
        if (chunk.done) {
          controller.close();
          end();
          return;
        }
        seen += chunk.value.byteLength;
        if (seen > maxBytes)
          throw new Error(`response body exceeded ${maxBytes} bytes for ${redact(url)}`);
        controller.enqueue(chunk.value);
      } catch (error) {
        if (done) return;
        controller.error(error);
        void reader.cancel(error).catch(() => {});
        end(true);
      }
    },
    cancel(reason) {
      end(true);
      void reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/** Optional mTLS material folded into the pinned dispatcher's `connect`. */
export interface GuardedConnectOptions {
  cert?: string;
  key?: string;
  ca?: string;
}

// `dispatcher` is an undici extension to the standard RequestInit — undici's
// fetch reads it, a test's fake baseFetch ignores it.
type PinnedInit = RequestInit & { dispatcher?: unknown };

/**
 * Passes one request through `dispatch` outside its own time. A reservation
 * that comes once the request was given up is of one never sent: it ends at once.
 */
export async function reserve(
  dispatch: DispatchGate | undefined,
  host: string,
  time: ReturnType<typeof spentTime>,
  signal: AbortSignal,
): Promise<DispatchSettled | undefined> {
  if (dispatch === undefined) return undefined;
  const reserving = dispatch({ host, timeoutMs: time.pause() });
  reserving.then(
    (end) => signal.aborted && end(),
    () => {},
  );
  const settled = await withinDeadline(reserving, signal);
  time.resume();
  return settled;
}

/**
 * Wraps `baseFetch` with the egress guard: validates the URL (scheme +
 * private-range + DNS), follows redirects manually so every `Location` is
 * re-validated (feeds rely on 302s, so this is the real SSRF bypass), applies a
 * single end-to-end timeout AbortSignal, and caps the streamed body size.
 *
 * The guard PINS the connection: it resolves+validates the hostname ONCE, then
 * dials only those addresses via a per-hop undici Agent whose `connect.lookup`
 * returns the pre-validated IPs, tried in turn (the Host header and TLS SNI stay the original
 * hostname). This closes the DNS-rebinding TOCTOU — a short-TTL name cannot pass
 * the check and then re-resolve to a private IP for the actual socket. Because
 * the dispatcher is honored by undici's fetch, `baseFetch` MUST default to
 * undici's fetch. `connect` carries optional mTLS material so the mTLS path pins
 * on the SAME dispatcher. `lookup` is injectable for tests.
 */
export function guardedFetch(
  baseFetch: typeof fetch = undiciFetch as unknown as typeof fetch,
  opts: FetchGuardOptions = guardOptionsFromEnv(),
  connect: GuardedConnectOptions = {},
  lookup: LookupFn = defaultLookup,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const startUrl = urlOf(input);
    let currentUrl = startUrl;
    let currentInit: RequestInit = { ...(init ?? {}) };

    const controller = new AbortController();
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal = callerSignal
      ? AbortSignal.any([controller.signal, callerSignal])
      : controller.signal;
    const time = spentTime(opts.timeoutMs, (what) =>
      controller.abort(new Error(`${what} timed out after ${opts.timeoutMs}ms`)),
    );
    let agent: Agent | undefined;
    let settled: DispatchSettled | undefined;
    let answer: Response | undefined;
    // Cut off without an answer, a request may still be at work where it went.
    const settle = (receivedBytes = 0) => {
      if (answer !== undefined || !signal.aborted) settled?.(answer, receivedBytes);
      settled = undefined;
      answer = undefined;
    };
    const finish = (failed = false, receivedBytes = 0) => {
      settle(receivedBytes);
      time.stop();
      if (agent) {
        void (failed ? agent.destroy() : agent.close()).catch(() => {});
        agent = undefined;
      }
    };
    try {
      signal.throwIfAborted();
      for (let hop = 0; hop <= opts.maxRedirects; hop++) {
        assertPublicUrl(currentUrl, opts.allowedHosts);
        assertProviderMethod(currentUrl, currentInit);
        const destination = new URL(currentUrl);
        const rawHost = destination.hostname;
        // `URL.hostname` keeps the brackets on an IPv6 literal (e.g. "[::1]"),
        // which dns.lookup cannot parse; strip them for the DNS check, mirroring
        // the bracket-strip assertPublicUrl already does.
        const host =
          rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
        // A grant admits direct queries only. Never extend it to an entire
        // hostname or a redirect target.
        const grantedQuery =
          hop === 0 &&
          currentInit.method === "POST" &&
          opts.osmQueryInterpreters?.has(destination.href) === true;
        const allowPrivate = grantedQuery || (opts.allowedHosts?.has(host.toLowerCase()) ?? false);
        const addrs = await withinDeadline(
          resolvePublicIps(host, lookup, { allowPrivate }),
          signal,
        );
        signal.throwIfAborted();
        const pinned = addrs.map(({ address, family }) => ({ address, family }));

        // Per-hop dispatcher that dials only the validated IPs. `connect.lookup`
        // receives the ORIGINAL hostname (so Host/SNI stay correct) but resolves
        // it to the pinned addresses — no second, unchecked DNS resolution
        // happens. `autoSelectFamily` makes the socket try them in turn, so an
        // address that refuses (an unreachable IPv6, say) falls back to the next.
        // HTTP/1.1 only: an HTTP/2 publisher resets a stream whose window stays
        // full while a long parse blocks the event loop (DGT, FIRMS and Bison
        // Futé did, mid-body), where HTTP/1.1 leaves the bytes waiting in TCP.
        agent = new Agent({
          allowH2: false,
          connect: {
            autoSelectFamily: true,
            lookup: (
              _h: string,
              _o: unknown,
              cb: (e: Error | null, addrs: LookupAddress[]) => void,
            ) => cb(null, pinned),
            ...(connect.cert ? { cert: connect.cert, key: connect.key, ca: connect.ca } : {}),
          },
        });

        settled = await reserve(opts.dispatch, destination.host, time, signal);
        signal.throwIfAborted();
        const res = await withinDeadline(
          baseFetch(currentUrl, {
            ...currentInit,
            redirect: "manual",
            signal,
            dispatcher: agent,
          } as PinnedInit),
          signal,
        );

        answer = res;
        if (REDIRECT_STATUSES.has(res.status)) {
          const location = res.headers.get("location");
          void res.body?.cancel().catch(() => {});
          void agent.destroy().catch(() => {});
          agent = undefined;
          settle();
          if (grantedQuery || currentInit.redirect === "error")
            throw new Error(`redirect refused fetching ${redact(currentUrl)}`);
          if (!location) {
            throw new Error(`redirect ${res.status} without Location from ${redact(currentUrl)}`);
          }
          const next = new URL(location, currentUrl).toString();
          // Re-validate the hop before the next iteration checks DNS. The allowlist
          // is passed too, so a redirect to a NON-allowed private host is still rejected.
          assertPublicUrl(next, opts.allowedHosts);
          // As fetch does: a 303 becomes a GET without the body, and so does a
          // 301 or 302 after a POST; 307/308 preserve method + body.
          const method = (currentInit.method ?? "GET").toUpperCase();
          if (
            res.status === 303 ||
            ((res.status === 301 || res.status === 302) && method === "POST")
          ) {
            const kept = [...new Headers(currentInit.headers)].filter(
              ([k]) => !BODY_HEADERS.has(k),
            );
            currentInit = { ...currentInit, method: "GET", body: undefined, headers: kept };
          }
          // A cross-origin hop must not replay credentials the outer caller
          // (e.g. makeAuthorizedFetch) injected for the ORIGINAL host onto a
          // DIFFERENT host, nor in the clear. A key travels in any header a publisher names
          // (`X-Api-Key`, `AccountKey`), so only content-neutral ones go on.
          if (leavesHost(new URL(currentUrl), new URL(next))) {
            // A body may be a credential itself (an OAuth client secret).
            if (currentInit.body !== undefined && currentInit.body !== null) {
              throw new Error(
                `redirect ${res.status} would send the request body to another host or unencrypted: ${redact(next)}`,
              );
            }
            const kept = [...new Headers(currentInit.headers)].filter(([k]) =>
              CROSS_HOST_HEADERS.has(k),
            );
            currentInit = { ...currentInit, headers: new Headers(kept) };
          }
          currentUrl = next;
          continue;
        }

        return capBody(res, opts.maxBytes, currentUrl, signal, finish);
      }
      throw new Error(`too many redirects (>${opts.maxRedirects}) fetching ${redact(startUrl)}`);
    } catch (error) {
      finish(true);
      throw error;
    }
  }) as typeof fetch;
}

/**
 * Whether a redirect leads where the request's credentials must not follow:
 * to another host, or from HTTPS to the same host unencrypted.
 */
const leavesHost = (from: URL, to: URL): boolean =>
  to.host !== from.host || (from.protocol === "https:" && to.protocol !== "https:");

/**
 * Parses a comma-separated hostname list into a lowercased Set, or undefined
 * when unset/empty (Compose's `${VAR:-}`). These hosts bypass the private-IP
 * rejection — an operator lists a self-hosted service they explicitly trust
 * (e.g. `overpass` for a same-network Overpass instance).
 */
export function parseAllowedHosts(raw: string | undefined): ReadonlySet<string> | undefined {
  if (raw == null || raw.trim() === "") return undefined;
  const hosts = raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  return hosts.length > 0 ? new Set(hosts) : undefined;
}

/**
 * Default ceiling on a feed's decompressed / response bytes. Sized above the
 * largest legitimate default-enabled feed — NDW's site table
 * (measurement.xml.gz) decompresses to ~373 MiB. That table (and the flow
 * feeds) are processed as a stream (SAX, one chunk at a time), so this cap
 * bounds cumulative bytes seen, not resident memory: raising it lets a large
 * legitimate feed complete without increasing RSS (which stays bounded by the
 * per-chunk read plus the small retained site-id map). A true decompression
 * bomb is still bounded by this finite cap plus the fetch timeout. Overridable
 * via OPENCONDITIONS_MAX_FEED_BYTES.
 */
export const DEFAULT_MAX_FEED_BYTES = 512 * 1024 * 1024;

/** The byte cap on a feed's response and decompressed bytes: OPENCONDITIONS_MAX_FEED_BYTES or the default. */
export function maxFeedBytes(env: NodeJS.ProcessEnv = process.env): number {
  return envInt(env, "OPENCONDITIONS_MAX_FEED_BYTES", DEFAULT_MAX_FEED_BYTES);
}

/** Reads the guard caps from the environment (defaults ~512 MB / 60 s / 5 hops). */
export function guardOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): FetchGuardOptions {
  // Only the two built-in aliases can receive the direct POST exception.
  const engine = env["OPENMAPX_OSM_QUERY_ENGINE"];
  const overpass = "http://openmapx-overpass:80";
  const regol = "http://openmapx-regol-server:8080";
  const primary = engine === "overpass" ? overpass : engine === "regol-server" ? regol : undefined;
  const list = env["OVERPASS_URLS"]?.trim();
  const bases = list ? list.split(",").map((base) => base.trim()) : [env["OVERPASS_URL"] ?? ""];
  const interpreters = new Set<string>();
  if (primary && bases[0] === primary) {
    for (const base of bases)
      if (base === overpass || base === regol)
        interpreters.add(new URL("/api/interpreter", base).href);
  }
  return {
    ...(interpreters.size ? { osmQueryInterpreters: interpreters } : {}),
    maxBytes: maxFeedBytes(env),
    timeoutMs: envInt(env, "OPENCONDITIONS_FETCH_TIMEOUT_MS", 60_000),
    maxRedirects: envInt(env, "OPENCONDITIONS_MAX_REDIRECTS", 5),
    allowedHosts: parseAllowedHosts(env["OPENCONDITIONS_EGRESS_ALLOWED_HOSTS"]),
  };
}

/**
 * Gunzip `raw` while capping the DECOMPRESSED size. Streams through zlib and
 * throws the moment the running decompressed total passes `maxBytes`, so a
 * highly-compressed "gzip bomb" cannot expand into an OOM.
 */
export async function boundedGunzip(raw: Buffer, maxBytes: number): Promise<Buffer> {
  const gunzip = createGunzip({ chunkSize: GUNZIP_CHUNK_BYTES });
  gunzip.end(raw); // write the whole compressed buffer, close the writable side
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of gunzip as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > maxBytes) {
      gunzip.destroy();
      throw new Error(`gunzip output exceeded ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
