/**
 * SSRF + resource-limit egress guard for the ingest fetch path. Ported from
 * OpenMapX's validate-url + safe-download (OpenConditions' own core has none).
 * A URL that any feed fetches — baked-in, operator-mounted, remote-pulled, or a
 * catalog/discover result — must pass these checks before a socket opens.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { createGunzip } from "node:zlib";
import { Agent, buildConnector, fetch as undiciFetch } from "undici";
import { hostOfUrl, isAddress, isGlobalAddress } from "./addresses.js";
import { envInt } from "./env-number.js";
import { GUNZIP_CHUNK_BYTES } from "./held.js";
import { assertProviderMethod } from "./provider-policy.js";
import { redactUrl as redact } from "./redact.js";

/**
 * Throws unless `url` is http(s) and leads to a public host: an address in it is
 * judged by {@link isGlobalAddress}, a name must not be one of this machine, and
 * there is no login.
 * What a name resolves to is checked by {@link resolvePublicIps} before a
 * connection is made.
 *
 * `allowedHosts` is an operator-configured set of trusted internal hostnames
 * (e.g. a self-hosted Overpass on the compose network) that may be private: the
 * scheme check always applies. Empty by default, so the guard is strict unless
 * an operator explicitly opts a host in.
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
  // No client here sends one, and undici repeats it in what it says of that.
  if (parsed.username || parsed.password) throw new Error("URLs with a login are not allowed");
  const host = hostOfUrl(parsed);
  if (allowedHosts?.has(host)) return;
  const local = /(^|\.)localhost\.?$/.test(host);
  if (host === "" || local || (isAddress(host) && !isGlobalAddress(host))) {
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

/**
 * The private hosts a request may still go to on its way from `from`, the host
 * whose redirect it follows: that one only. The operator allows a private host
 * for what is configured to go there, not for where a publisher sends it.
 */
function allowedHostsFrom(
  from: string | undefined,
  allowedHosts: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  if (from === undefined || allowedHosts === undefined) return allowedHosts;
  return allowedHosts.has(from) ? new Set([from]) : undefined;
}

export type LookupAddress = { address: string; family: number };
export type LookupFn = (
  hostname: string,
  opts: { all: true; verbatim: true },
) => Promise<LookupAddress[]>;

const defaultLookup: LookupFn = (hostname, opts) =>
  dnsLookup(hostname, opts) as Promise<LookupAddress[]>;

/**
 * Resolves `hostname`, validates every returned address by
 * {@link isGlobalAddress}, and RETURNS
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
  if (!addresses.every(({ address }) => isGlobalAddress(address))) {
    throw new Error(`Hostname ${hostname} resolves to a private IP`);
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
 * wire where its length was declared, else what of it was read; absent, none.
 */
export type DispatchGate = (request: DispatchRequest) => Promise<DispatchSettled>;
export type DispatchSettled = (
  response?: Pick<Response, "status" | "headers">,
  receivedBytes?: number,
) => void;

export interface FetchGuardOptions {
  /** What every request, redirect hops included, has to pass before it is sent. */
  dispatch?: DispatchGate;
  /**
   * Wraps the client that sends, whichever a request goes by: what it sends and receives is
   * counted there. `kept` marks a request that must not be cut off once it was let go
   * ({@link GuardedConnectOptions.connected}): it may be refused before it is sent, and is
   * only counted after that.
   */
  metered?: (send: typeof fetch, kept: boolean) => typeof fetch;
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
   * size/timeout caps) still applies, and a redirect reaches one from that host
   * itself only. Undefined/empty keeps the guard strict.
   */
  allowedHosts?: ReadonlySet<string>;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The request headers a redirect to another host keeps: none can carry a credential. */
const CROSS_HOST_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-language",
  "content-type",
  "user-agent",
]);

/** The headers that describe a request body, dropped with it when a redirect turns the request into a GET. */
const BODY_HEADERS: ReadonlySet<string> = new Set([
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
]);

/** Wait for an operation without letting an unresponsive DNS resolver or body outlive the deadline. */
function withinDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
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
function spentTime(budgetMs: number, late: (what: "fetch" | "reservation") => void) {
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

/** As much of a refusal is taken in at once: more than any message of an API. */
const REFUSAL_BYTES = 64 * 1024;

/**
 * Bound streamed bytes and retain the request deadline until consumption or cancellation.
 * Until then the connection stays open and the request counts as under way. The body
 * of a refusal is taken in by itself, so that one nobody looks at keeps neither.
 */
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
  const source: UnderlyingDefaultSource<Uint8Array> = {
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
  };
  const ahead = res.ok
    ? undefined
    : new ByteLengthQueuingStrategy({ highWaterMark: REFUSAL_BYTES });
  return new Response(new ReadableStream(source, ahead), {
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

/** What the connection of a request needs besides its address. */
export interface GuardedConnectOptions {
  /** The client certificate, shown only to the host the request was made to. */
  cert?: string;
  key?: string;
  ca?: string;
  /**
   * Sends the request in place of the base fetch: one exchange, no redirect
   * followed. It resolves the name again, since nobody can pin its connection, so
   * it is given `https` addresses only, where a host has to prove its name.
   */
  client?: typeof fetch;
  /**
   * Awaited for each request once its connection stands, before anything is
   * written to it, and not at all for one that never comes that far. Rejecting
   * keeps the request from being sent, and the fetch rejects with the same error.
   * What it returns is called as the request is handed to the connection: one it
   * is not called for was certainly not sent, whatever the fetch rejects with. Once it was
   * called, the signal the request was made with ends it no more, nor does `metered`: what
   * it was answered with arrives, for as long as the guard's own time allows.
   * `signal` ends with the request. A client that does not connect through this
   * guard may connect at any time, so it is asked before that one is given the request.
   */
  connected?: (signal: AbortSignal) => Promise<() => void>;
}

// `dispatcher` is an undici extension to the standard RequestInit — undici's
// fetch reads it, a test's fake baseFetch ignores it.
type PinnedInit = RequestInit & { dispatcher?: unknown };

/** `connect` is this guard's own extension: it reads it and sends it to nobody. */
type GuardedInit = RequestInit & { connect?: GuardedConnectOptions };

/**
 * `guarded` with what the connection of its requests needs. That travels on the
 * request, as its headers do, so every layer between here and {@link guardedFetch}
 * treats the request like any other.
 */
export function withConnection(
  guarded: typeof fetch,
  connect: GuardedConnectOptions,
): typeof fetch {
  return (input, init) => {
    const own = (init as GuardedInit | undefined)?.connect;
    return guarded(input, { ...init, connect: { ...own, ...connect } } as GuardedInit);
  };
}

type Connected = NonNullable<GuardedConnectOptions["connected"]>;

/**
 * Asks `connected` of a request that is still wanted. What it returns lets the request go,
 * unless it is not wanted any more by then, and from there on `letGo` keeps its caller from
 * ending it.
 */
async function askConnected(
  connected: Connected,
  signal: AbortSignal,
  letGo: () => void,
): Promise<() => void> {
  signal.throwIfAborted();
  const sent = await connected(signal);
  return () => {
    signal.throwIfAborted();
    letGo();
    sent();
  };
}

/** Follows `of` until it is let go: whoever gave that one ends nothing after that. */
function untilLetGo(of: AbortSignal): { signal: AbortSignal; letGo: () => void } {
  const followed = new AbortController();
  const abort = () => followed.abort(of.reason);
  of.addEventListener("abort", abort, { once: true });
  if (of.aborted) abort();
  return { signal: followed.signal, letGo: () => of.removeEventListener("abort", abort) };
}

/** undici's own connector, which hands a connection over only once `connected` has agreed. */
function connectorAsking(
  ask: () => Promise<() => void>,
  options: buildConnector.BuildOptions,
): buildConnector.connector {
  const connect = buildConnector(options);
  return (to, callback) =>
    // Returned, as undici's own returns it: an attempt is ended by its socket.
    connect(to, (error, socket) => {
      if (error) {
        callback(error, null);
        return;
      }
      ask()
        .then((sent) => {
          if (socket.destroyed) {
            throw new Error("the connection closed before the request was sent");
          }
          sent();
        })
        .then(
          () => callback(null, socket),
          (cause: unknown) => {
            socket.destroy();
            callback(cause instanceof Error ? cause : new Error("not sent", { cause }), null);
          },
        );
    });
}

/**
 * Passes one request through `dispatch` outside its own time. A reservation
 * that comes once the request was given up is of one never sent: it ends at once.
 */
async function reserve(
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
 * undici's fetch. `connect` is what the connection of every request needs, and a
 * request can bring more ({@link withConnection}): a client certificate pins on
 * the SAME dispatcher. `lookup` is injectable for tests.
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
    const { connect: own, ...sent } = (init ?? {}) as GuardedInit;
    let needs: GuardedConnectOptions = { ...connect, ...own };
    let currentInit: RequestInit = sent;
    let redirectedBy: string | undefined;

    const controller = new AbortController();
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const followed = callerSignal && needs.connected ? untilLetGo(callerSignal) : undefined;
    const letGo = () => followed?.letGo();
    const ends = followed?.signal ?? callerSignal;
    const signal = ends ? AbortSignal.any([controller.signal, ends]) : controller.signal;
    const time = spentTime(opts.timeoutMs, (what) =>
      controller.abort(new Error(`${what} timed out after ${opts.timeoutMs}ms`)),
    );
    let agent: Agent | undefined;
    let settled: DispatchSettled | undefined;
    let answer: Response | undefined;
    /** Why `connected` kept the request back, which the client wraps in an error of its own. */
    let refusal: { error: unknown } | undefined;
    // Cut off without an answer, a request may still be at work where it went.
    const settle = (receivedBytes = 0) => {
      if (answer !== undefined || !signal.aborted) settled?.(answer, receivedBytes);
      settled = undefined;
      answer = undefined;
    };
    const finish = (failed = false, receivedBytes = 0) => {
      settle(receivedBytes);
      time.stop();
      letGo();
      if (agent) {
        void (failed ? agent.destroy() : agent.close()).catch(() => {});
        agent = undefined;
      }
    };
    try {
      signal.throwIfAborted();
      for (let hop = 0; hop <= opts.maxRedirects; hop++) {
        const allowedHosts = allowedHostsFrom(redirectedBy, opts.allowedHosts);
        assertPublicUrl(currentUrl, allowedHosts);
        assertProviderMethod(currentUrl, currentInit);
        const destination = new URL(currentUrl);
        const { client, connected, ...tls } = needs;
        if (client && destination.protocol !== "https:") {
          throw new Error("Impersonated requests must use https");
        }
        const host = hostOfUrl(destination);
        // A grant admits direct queries only. Never extend it to an entire
        // hostname or a redirect target.
        const grantedQuery =
          hop === 0 &&
          currentInit.method === "POST" &&
          opts.osmQueryInterpreters?.has(destination.href) === true;
        const allowPrivate = grantedQuery || (allowedHosts?.has(host) ?? false);
        const addrs = await withinDeadline(
          resolvePublicIps(host, lookup, { allowPrivate }),
          signal,
        );
        signal.throwIfAborted();
        const pinned = addrs.map(({ address, family }) => ({ address, family }));

        const ask =
          connected &&
          (() =>
            askConnected(connected, signal, letGo).catch((error: unknown) => {
              refusal = { error };
              throw error;
            }));
        // Only undici's own fetch goes by the agent below. Any other may connect when it likes.
        const dials = !client && baseFetch === (undiciFetch as unknown as typeof fetch);

        // Per-hop dispatcher that dials only the validated IPs. `connect.lookup`
        // receives the ORIGINAL hostname (so Host/SNI stay correct) but resolves
        // it to the pinned addresses — no second, unchecked DNS resolution
        // happens. `autoSelectFamily` makes the socket try them in turn, so an
        // address that refuses (an unreachable IPv6, say) falls back to the next.
        // HTTP/1.1 only: an HTTP/2 publisher resets a stream whose window stays
        // full while a long parse blocks the event loop (DGT, FIRMS and Bison
        // Futé did, mid-body), where HTTP/1.1 leaves the bytes waiting in TCP.
        if (!client) {
          const connect = {
            autoSelectFamily: true,
            lookup: (
              _h: string,
              _o: unknown,
              cb: (e: Error | null, addrs: LookupAddress[]) => void,
            ) => cb(null, pinned),
            ...(tls.cert ? tls : {}),
          };
          agent = new Agent({
            allowH2: false,
            connect: ask && dials ? connectorAsking(ask, { allowH2: false, ...connect }) : connect,
          });
        }

        settled = await reserve(opts.dispatch, destination.host, time, signal);
        signal.throwIfAborted();
        if (ask && !dials) (await withinDeadline(ask(), signal))();
        const send = client ?? baseFetch;
        const res = await withinDeadline(
          (opts.metered?.(send, connected !== undefined) ?? send)(currentUrl, {
            ...currentInit,
            redirect: "manual",
            signal,
            ...(agent ? { dispatcher: agent } : {}),
          } as PinnedInit),
          signal,
        );

        answer = res;
        if (REDIRECT_STATUSES.has(res.status)) {
          const location = res.headers.get("location");
          void res.body?.cancel().catch(() => {});
          void agent?.destroy().catch(() => {});
          agent = undefined;
          settle();
          if (grantedQuery || currentInit.redirect === "error")
            throw new Error(`redirect refused fetching ${redact(currentUrl)}`);
          if (!location) {
            throw new Error(`redirect ${res.status} without Location from ${redact(currentUrl)}`);
          }
          const next = new URL(location, currentUrl).toString();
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
          // (`X-Api-Key`, `AccountKey`), so only content-neutral ones go on. Nor is
          // the client certificate shown there.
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
            needs = {
              ...(client ? { client } : {}),
              ...(connected ? { connected } : {}),
            };
          }
          currentUrl = next;
          redirectedBy = host;
          continue;
        }

        return capBody(res, opts.maxBytes, currentUrl, signal, finish);
      }
      throw new Error(`too many redirects (>${opts.maxRedirects}) fetching ${redact(startUrl)}`);
    } catch (error) {
      finish(true);
      throw refusal ? refusal.error : error;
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

/** Undefined on standalone installs. An empty grant must never select a public default. */
export function managedInterpreters(env: NodeJS.ProcessEnv): string[] | undefined {
  // Only the two built-in aliases can receive the direct POST exception.
  const engine = env["OPENMAPX_OSM_QUERY_ENGINE"];
  if (engine === undefined) return undefined;
  const overpass = "http://openmapx-overpass:80";
  const regol = "http://openmapx-regol-server:8080";
  const primary = engine === "overpass" ? overpass : engine === "regol-server" ? regol : undefined;
  const bases = env["OVERPASS_URLS"]?.split(",").map((base) => base.trim()) ?? [];
  if (!primary || bases[0] !== primary || new Set(bases).size !== bases.length) return [];
  return bases.every((base) => base === overpass || base === regol) ? bases : [];
}

/** Reads the guard caps from the environment (defaults ~512 MB / 60 s / 5 hops). */
export function guardOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): FetchGuardOptions {
  const interpreters = new Set(
    managedInterpreters(env)?.map((base) => new URL("/api/interpreter", base).href),
  );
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
