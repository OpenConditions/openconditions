import { createHash } from "node:crypto";
import { slotFacts } from "@openconditions/importer-contract";
import { makeAuthorizedFetch } from "./auth.js";
import { NO_CREDENTIALS } from "./catalog/credentials.js";
import {
  type ChildFeed,
  catalogResolverFor,
  registryUrl,
  resolveWithSnapshot,
} from "./catalog/resolvers.js";
import { feedEndpoint, resolveEndpointUrls } from "./catalog/templates.js";
import type { CatalogFeed, FeedEndpoint, FetchFn } from "./catalog/types.js";
import { withConnection } from "./egress.js";
import { endpointFetch } from "./endpoint-budget.js";
import { fetchEndpointEach, walkedRole } from "./fetch-each.js";
import { fetchEndpointFollow } from "./fetch-follow.js";
import { fetchEndpointPagination, pagesInSequence } from "./fetch-pagination.js";
import { createHttpFreshness, fetchEndpointGeofa } from "./fetch-special.js";
import { statedMore } from "./fetch-stated.js";
import {
  abortable,
  fetchAllBounded,
  fetchFanout,
  fetchOverpass,
  MAX_DECOMPRESSED_BYTES,
  pacedFetch,
  patientFetch,
  requestInit,
  withChangesSince,
} from "./fetch-transport.js";
import {
  type BulletinMessage,
  createFetchState,
  type FetchOptions,
  type FetchResult,
  type FetchState,
  fanoutResult,
  type KeptItem,
  type KeptItems,
  type PlannedRole,
  type ReceivedResponse,
} from "./fetch-types.js";
import { impersonatingFetch } from "./impersonate.js";
import { memoryAccounts } from "./provider-account.js";
import { assertProviderMethod, listingInit, listingRoles } from "./provider-policy.js";
import { acquirePun, onPunHost, punElapsedMs, punHostFetch } from "./pun.js";
import { feedSecretValues, redactSecrets, redactUrl } from "./redact.js";
import { requestDefinition } from "./request-definition.js";
import { unzipEntries } from "./zip.js";

export {
  type BulletinMessage,
  createFetchState,
  type FetchOptions,
  type FetchResult,
  type FetchState,
  fetchOverpass,
  type KeptItem,
  type KeptItems,
  type PlannedRole,
  type ReceivedResponse,
  withChangesSince,
};

/** The entries an unzipped archive may list when its endpoint sets no bound. */
const DEFAULT_MAX_ZIP_ENTRIES = 10_000;

const sharedFetchState = createFetchState();
/** What a caller without stored accounts shares within this process. */
const fallbackAccounts = memoryAccounts();

/**
 * Drops what is kept of a feed's answers, bodies and validators: they came to
 * other requests or another account, or may be kept no longer. Its pacing and a
 * refusal it has to wait out stay.
 */
export function forgetAnswers(
  feedId: string,
  state: FetchState = sharedFetchState,
  role?: string,
): void {
  const prefix = role === undefined ? `${feedId}#` : `${feedId}#${role}\0`;
  for (const key of state.conditional.keys()) {
    if (key.startsWith(prefix)) state.conditional.delete(key);
  }
}

/** Shallow equality match of a resolved child against a catalog filter. */
function matchesFilter(child: ChildFeed, filter?: Record<string, unknown>): boolean {
  if (!filter) return true;
  return Object.entries(filter).every(
    ([k, v]) => (child as unknown as Record<string, unknown>)[k] === v,
  );
}

/** The static URLs of one role of a resolved child; a child without the role has none. */
function childUrls(child: ChildFeed, role: string): string[] {
  const endpoint = child.endpoints[role];
  if (!endpoint) return [];
  return endpoint.urls ?? (endpoint.url ? [endpoint.url] : []);
}

/** What whole answers to requests without paging say of records they do not hold. */
function incompleteOf(
  urls: readonly string[],
  answers: readonly { buffer: Buffer; headers: Headers }[],
): { incomplete?: string } {
  const doubts = new Set(
    answers.flatMap(({ buffer, headers }, i) => statedMore(urls[i] ?? "", buffer, headers) ?? []),
  );
  return doubts.size > 0 ? { incomplete: [...doubts].join("; ") } : {};
}

/** The zip archive entries `unzip` names, as the role's payloads; the archives stay the responses. */
function unzipped(result: FetchResult, unzip: NonNullable<FeedEndpoint["unzip"]>): FetchResult {
  if (result.status !== "fetched" && result.status !== "partial") return result;
  const entries = unzip.entries === undefined ? undefined : new RegExp(unzip.entries);
  const buffers: Buffer[] = [];
  const urls: string[] = [];
  for (const [i, zip] of result.buffers.entries()) {
    const found = unzipEntries(zip, {
      ...(entries ? { entries } : {}),
      maxEntries: unzip.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES,
      maxBytes: MAX_DECOMPRESSED_BYTES,
    });
    const url = result.urls[i];
    if (url === undefined) {
      throw new Error(`unzip: missing URL for archive at index ${i}`);
    }
    for (const entry of found) {
      buffers.push(entry.data);
      urls.push(url);
    }
  }
  return { ...result, buffers, urls, responses: result.responses ?? result.buffers };
}

/**
 * Resolves the URL(s) of one endpoint of a feed and fetches each one, returning
 * a {@link FetchResult}. Buffers are gunzipped transparently when the response
 * bytes start with the gzip magic bytes 0x1f 0x8b. Every request carries the
 * endpoint's `method`, `body` and `headers`, their `${field}`s filled from the
 * feed's credentials. When to call it is the caller's. The
 * caller passes the guarded fetch without credentials, whatever it laid over it
 * (`guardedFetch` at its end); the feed's authorization is applied here, and an
 * impersonating client is named to the guard.
 *
 * `feed.catalog`, when present, resolves a registry into children (live, with a
 * vendored-snapshot fallback) and fans the URLs of their `role` endpoints out
 * tolerantly, taking precedence over the feed's own URL. Registry requests
 * skip conditional caching. An empty set yields no endpoint, failed siblings
 * yield a partial result and failure of every request throws.
 * Otherwise the endpoint's `url` or `urls` are templates, and `expand` fans them
 * out over a comma-separated credential. Multi-URL sets fetch with bounded
 * concurrency so a large resolved URL set cannot fire every request at once. An
 * endpoint with `fanout: "tolerant"` and more than one URL is instead routed
 * through the same per-URL tolerant fetcher as the catalog path (see below).
 *
 * Politeness on the static/template path: each URL sends its cached
 * ETag/Last-Modified, kept per `${feed.id}#${role}`, and an endpoint whose every
 * URL replied 304 is "not-modified" so the caller preserves last-good rows
 * instead of re-swapping. That holds for the reader that decoded the accepted
 * answer alone: for another one, held bodies are returned to be decoded again, and
 * a URL whose body nobody holds is asked for as a whole.
 *
 * An endpoint with `unzip` answers with zip archives: the entries it names
 * are the role's payloads, whichever way the archives were fetched.
 */
export async function fetchEndpoint(
  feed: CatalogFeed,
  role: string,
  baseFetch: FetchFn,
  opts: FetchOptions = {},
): Promise<FetchResult> {
  opts.signal?.throwIfAborted();
  const none = feed.rawRetention === "none";
  const state = opts.state ?? sharedFetchState;
  if (opts.slot !== undefined && slotFacts(opts.slot).delivery === "generation") {
    if (opts.readIndex === undefined) {
      throw new Error(`feed ${feed.id}: no importer to read the index of its files`);
    }
    return acquirePun(
      baseFetch,
      feedEndpoint(feed, role).url,
      opts.readIndex,
      none ? undefined : state,
      {
        signal: opts.signal,
        onHeldOver: opts.onHeldOver,
        accounts: opts.accounts,
        elapsedMs: punElapsedMs(process.env),
      },
    );
  }
  if (Object.values(feed.endpoints).some(({ url, urls = [] }) => [url, ...urls].some(onPunHost)))
    baseFetch = punHostFetch(baseFetch, opts.accounts ?? fallbackAccounts);
  const unzip = feedEndpoint(feed, role).unzip;
  const aged =
    opts.slot?.shownWhile === "http-fresh"
      ? createHttpFreshness(feed, baseFetch, opts.at ?? Date.now())
      : undefined;
  if (none) forgetAnswers(feed.id, state);
  const result = await abortable(
    fetchRole(
      feed,
      role,
      aged ? aged.fetchFn : baseFetch,
      none ? { ...opts, kept: undefined } : opts,
    ),
    opts.signal,
  );
  if (none && (result.status === "fetched" || result.status === "partial")) delete result.kept;
  aged?.stampExpiry(result);
  return unzip ? unzipped(result, unzip) : result;
}

async function fetchRole(
  feed: CatalogFeed,
  role: string,
  baseFetch: FetchFn,
  opts: FetchOptions,
): Promise<FetchResult> {
  const state = opts.state ?? sharedFetchState;
  const credentials = opts.credentials ?? NO_CREDENTIALS;
  const cell = opts.cell;
  const at = opts.at ?? Date.now();
  const endpoint = feedEndpoint(feed, role);
  const listing = listingRoles(feed).has(role);
  const buildInit = (): RequestInit => {
    const init = { ...requestInit(feed, role, credentials, cell, at), signal: opts.signal };
    return listing ? listingInit(init) : init;
  };
  const endpointUrls = () =>
    withChangesSince(resolveEndpointUrls(feed, role, credentials, cell, at), endpoint, opts.since);
  // The whole role at once: a tolerant fan-out would ask for the rest of its URLs.
  if (!endpoint.each && !endpoint.reference && !feed.catalog) {
    for (const url of endpointUrls()) assertProviderMethod(url, listing);
  }

  // Query masking misses credentials embedded in URL paths.
  const redact = (s: string) => redactSecrets(s, feedSecretValues(feed, credentials));

  // The caller's fetch is the guarded one without credentials; an impersonating
  // client and the feed's authorization are added here, on top of it. The base
  // itself is what a followed URL is fetched with.
  if (endpoint.impersonate && feed.auth?.kind === "mtls") {
    throw new Error("impersonate cannot be combined with mtls auth");
  }
  const transport = endpoint.impersonate
    ? withConnection(baseFetch, { client: impersonatingFetch(opts.impersonation) })
    : baseFetch;
  const base = endpointFetch(transport, endpoint, feed.rawRetention);
  const authorized = makeAuthorizedFetch(feed, base, credentials, Date.now, opts.grants, endpoint);
  // A bulk fetch keeps to the feed's stated rate here; a cell read is paced
  // by the on-demand request budget instead. A followed URL is not the
  // publisher's API and goes unpaced.
  const perMinute = feed.requestLimits?.perMinute;
  let fetchFn = authorized;
  if (perMinute !== undefined && !cell) {
    let pacer = state.pacers.get(feed.id);
    if (!pacer) {
      pacer = { starts: [], turn: Promise.resolve() };
      state.pacers.set(feed.id, pacer);
    }
    fetchFn = pacedFetch(pacer, perMinute, authorized, opts.signal);
  }
  // Every role of a feed with a page sequence holds off after a refused page.
  // A cell read has a reader waiting: it fails at once instead.
  if (!cell && Object.values(feed.endpoints).some((e) => pagesInSequence(e.pagination))) {
    fetchFn = patientFetch(fetchFn, feed.id, state.refusedUntil, {
      replay: pagesInSequence(endpoint.pagination),
      signal: opts.signal,
    });
  }

  if (endpoint.plan !== undefined) {
    if (opts.planned === undefined) {
      throw new Error(`${feed.id}: ${role} is acquired by its reader's plan alone`);
    }
    const { signal, onHeldOver } = opts;
    return opts.planned({ feed, role, state, fetchFn, redact, at, signal, onHeldOver });
  }

  // Resolvers and GeoFA build their own request options, including local deadlines.
  const caller = opts.signal;
  const providerFetch: FetchFn = caller
    ? async (input, init) => {
        const local = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const signal = local ? AbortSignal.any([caller, local]) : caller;
        signal.throwIfAborted();
        return fetchFn(input, { ...init, signal });
      }
    : fetchFn;
  if (endpoint.geofa !== undefined || opts.slot?.completeness?.absence === "qualified") {
    const accounts = opts.accounts ?? fallbackAccounts;
    return fetchEndpointGeofa(feed, endpoint, endpointUrls(), accounts, at, providerFetch, caller);
  }

  if (feed.catalog) {
    const resolver = catalogResolverFor(feed, opts.resolvers ?? []);
    if (opts.interpret === undefined) {
      throw new Error(`feed ${feed.id}: no importer to read the registry of ${resolver.id}`);
    }
    // A registry can list a feed; only its resolver's review approves one.
    const children = (
      await resolveWithSnapshot(resolver, feed, opts.interpret, providerFetch)
    ).filter(
      (child) => child.selectionState === "approved" && matchesFilter(child, feed.catalog?.filter),
    );
    const urls = children.flatMap((child) => childUrls(child, role));
    // The feed's review and its credentials are for the registry's host. A child that lies
    // elsewhere is asked once it is approved as a feed of its own.
    const { host } = new URL(registryUrl(feed, resolver.id));
    const elsewhere = urls.find((url) => URL.parse(url)?.host !== host);
    if (elsewhere !== undefined) {
      throw new Error(
        `feed ${feed.id}: ${resolver.id} names ${redact(redactUrl(elsewhere))}, which is not on its own host`,
      );
    }
    const fanout = await fetchFanout(urls, fetchFn, redact, buildInit());
    if (fanout.total === 0) {
      return { status: "no-endpoint", reason: "missing-configuration", validatedAtNetwork: false };
    }
    return fanoutResult(fanout);
  }

  // Each: one request per item read from another role's payload. The items
  // come from `opts.eachSource`, which the caller supplies from that role's
  // latest fetch; without it there is nothing to read and the role fails.
  if (endpoint.each) {
    return fetchEndpointEach(
      feed,
      role,
      endpoint,
      endpoint.each,
      opts,
      credentials,
      at,
      fetchFn,
      redact,
    );
  }

  // Follow: the response names the URL of the data (a download page's CSV
  // link, a batch call's presigned link). The data URL is fetched without the
  // feed's credentials, and always: the page is not the payload, so no
  // conditional request applies.
  if (endpoint.follow) {
    return fetchEndpointFollow(
      feed,
      role,
      endpoint.follow,
      endpointUrls(),
      fetchFn,
      base,
      credentials,
      cell,
      at,
      redact,
      opts.signal,
    );
  }

  // Pagination: follow `$skip` until the last (short) page, each page's link
  // to the next until a page names none, or the latest time received until a
  // page is not full. Skips conditional-GET/`unchanged` handling (a paged
  // resource changes each cycle, so an ETag buys nothing) — like the fan-out
  // paths above.
  if (endpoint.pagination) {
    return fetchEndpointPagination(
      feed.id,
      role,
      endpoint,
      endpoint.pagination,
      endpointUrls(),
      buildInit,
      state,
      at,
      fetchFn,
      redact,
      opts.changes === true || endpoint.changesSince !== undefined,
    );
  }

  const urls = endpointUrls();

  // The expanded Overpass URLs are alternatives, never independent partitions.
  if (endpoint.expand === "@overpass.urls") {
    const { url, buffer, payload } = await fetchOverpass(urls, fetchFn, buildInit(), redact);
    return {
      status: "fetched",
      accept: () => {},
      buffers: [buffer],
      urls: [url],
      payloads: [payload],
      validatedAtNetwork: true,
      partitions: { succeeded: 1, failed: 0, total: 1 },
    };
  }

  // `fanout: "tolerant"` opts a large multi-URL fan-out (one URL per site or
  // region) into the same per-URL tolerant fetcher the catalog path uses,
  // instead of the all-or-nothing `fetchAllBounded` below, so one dead sub-URL
  // yields a partial result rather than failing the poll. This skips
  // conditional-GET/`unchanged` handling entirely (fetchFanout doesn't do
  // ETag/304), the price of that tolerance. Endpoints without it (or with a
  // single URL) fall through to the static path.
  if (endpoint.fanout === "tolerant" && urls.length > 1) {
    return fanoutResult(
      await fetchFanout(urls, fetchFn, redact, buildInit(), walkedRole(feed, role)),
    );
  }

  // A cell read is a one-off request for one place: no validators are read or
  // written, so nothing of it outlives the call.
  if (cell) {
    if (urls.length === 0) {
      return { status: "no-endpoint", reason: "missing-configuration", validatedAtNetwork: false };
    }
    const results = await fetchAllBounded(
      urls,
      fetchFn,
      buildInit(),
      undefined,
      false,
      redact,
      opts.signal,
    );
    return {
      status: "fetched",
      accept: () => {},
      buffers: results.map((r) => r.buffer),
      urls,
      payloads: results.map((r) => r.payload),
      ...incompleteOf(urls, results),
      validatedAtNetwork: true,
      partitions: { succeeded: results.length, failed: 0, total: results.length },
    };
  }

  // The subscription file can change without a feed edit. Bind validators to
  // the complete ordered expansion, without retaining its secrets in sourceConfig.
  const stateKey = `${feed.id}#${role}`;
  const definition = opts.requestKey ?? JSON.stringify(requestDefinition(feed));
  const config = endpoint.expand
    ? createHash("sha256")
        .update(JSON.stringify([definition, urls]))
        .digest("hex")
    : definition;
  const reuse =
    !opts.forceBody && feed.rawRetention !== "none" && state.sourceConfig.get(stateKey) === config;

  // An `expand` credential with no items yet — a dormant, uncredentialed feed.
  if (urls.length === 0) {
    return { status: "no-endpoint", reason: "missing-configuration", validatedAtNetwork: false };
  }

  const cacheKey = (url: string) => `${stateKey}\0${url}`;
  const init = buildInit();
  // Retain last bodies only for multi-URL feeds — a single-URL feed skips whole
  // on 304 (below) and never re-reads its cached body, so caching it just holds
  // tens of MB of off-heap Buffer per feed for nothing.
  // Downloads are provisional: a failed parse, completeness check or transaction
  // must retry against the last published validators, including mixed 200/304 batches.
  const { reader, holdsAnswer = false, decodesHeld = false } = opts;
  const priors = urls.flatMap((url) => {
    const prior = reuse ? state.conditional.get(cacheKey(url)) : undefined;
    const serves =
      holdsAnswer || prior?.body !== undefined || (prior?.reader === reader && !decodesHeld);
    return prior && serves ? [[url, prior] as const] : [];
  });
  const unread = priors.some(([, prior]) => prior.reader !== reader);
  const provisional: FetchState = {
    conditional: new Map(priors),
    sourceConfig: state.sourceConfig,
    pacers: state.pacers,
    refusedUntil: state.refusedUntil,
  };
  const results = await fetchAllBounded(
    urls,
    fetchFn,
    init,
    feed.rawRetention === "none" ? undefined : provisional,
    urls.length > 1,
    redact,
    opts.signal,
    unread && priors.every(([, prior]) => prior.body !== undefined),
  );
  const accept = (decodedBy?: string) => {
    if (feed.rawRetention === "none") return;
    state.sourceConfig.set(stateKey, config);
    // A URL the endpoint no longer names (yesterday's dated URL, a dropped
    // expand item) is never asked again: its validators go.
    for (const key of state.conditional.keys()) {
      if (key.startsWith(`${stateKey}\0`) && !urls.includes(key.slice(stateKey.length + 1))) {
        state.conditional.delete(key);
      }
    }
    for (const url of urls) {
      const accepted = provisional.conditional.get(url);
      if (accepted) state.conditional.set(cacheKey(url), { ...accepted, reader: decodedBy });
    }
  };

  if (results.length === 0) {
    return {
      status: "not-modified",
      validatedAtNetwork: true,
      ...(unread ? { unread: { accept } } : {}),
    };
  }
  return {
    status: "fetched",
    accept,
    buffers: results.map((r) => r.buffer),
    urls,
    payloads: results.map((r) => r.payload),
    ...incompleteOf(urls, results),
    validatedAtNetwork: true,
    partitions: { succeeded: results.length, failed: 0, total: results.length },
  };
}
