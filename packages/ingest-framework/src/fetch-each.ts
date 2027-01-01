import { coreLog } from "@openconditions/core";
import type { CredentialValues } from "./catalog/credentials.js";
import { eachItemPath, resolveEachUrl } from "./catalog/templates.js";
import type { CatalogFeed, FeedEndpoint, FetchFn } from "./catalog/types.js";
import type { PayloadDigest } from "./digest.js";
import {
  abortable,
  assertDenseUrls,
  FANOUT_CONCURRENCY,
  fetchErrorText,
  fetchOne,
  looksLikeHtml,
  requestInit,
} from "./fetch-transport.js";
import {
  type FetchOptions,
  type FetchResult,
  fanoutResult,
  type ItemsFetch,
  type KeptItem,
  type KeptItems,
} from "./fetch-types.js";
import { heldBuffer, holdPayload } from "./held.js";
import { getPath } from "./layouts/row.js";
import { assertProviderMethod, listingInit } from "./provider-policy.js";
import { redactUrl } from "./redact.js";

type EachSpec = NonNullable<FeedEndpoint["each"]>;

/**
 * The items a per-item endpoint is fetched for: `field` of every record at
 * `records` in each source payload, in order, each item once. The field is a
 * string, a number or a list of strings; anything else contributes nothing,
 * and an item is never made up. With `pattern`, only the values it matches
 * count, and its first group is the item. An item that could leave the path
 * it fills is refused and counted.
 */
function eachItems(
  each: EachSpec,
  sources: readonly Buffer[],
): { items: string[]; refused: number } {
  const pattern = each.pattern === undefined ? undefined : new RegExp(each.pattern);
  const items = new Set<string>();
  const refused = new Set<string>();
  const take = (value: string) => {
    const item = pattern ? pattern.exec(value)?.[1] : value;
    if (item === undefined || item === "") return;
    if (eachItemPath(item) === undefined) refused.add(item);
    else items.add(item);
  };
  for (const source of sources) {
    let doc: unknown;
    try {
      doc = JSON.parse(source.toString("utf8"));
    } catch {
      throw new Error(`each: the ${each.role} payload is not valid JSON`);
    }
    const records = getPath(doc, each.records ?? "");
    if (!Array.isArray(records)) {
      throw new Error(`each: no list at ${each.records} in the ${each.role} payload`);
    }
    for (const record of records) {
      const value = getPath(record, each.field ?? "");
      if (typeof value === "string") take(value);
      else if (typeof value === "number" && Number.isFinite(value)) take(String(value));
      else if (Array.isArray(value)) {
        for (const element of value) if (typeof element === "string") take(element);
      }
    }
  }
  return { items: [...items], refused: refused.size };
}

/**
 * Fetches each URL with bounded concurrency, each answer in its URL's slot
 * and a failed one left empty. The first strict failure cancels queued and
 * in-flight siblings. Tolerant batches log and count each failed URL.
 * `html` takes an HTML page as an answer (a directory listing) instead of a
 * sign of an error page. No validator is read or written: an item's response
 * is never conditional on another's, and the list of items changes with its
 * source.
 */
async function fetchSlots(
  urls: readonly string[],
  fetchFn: FetchFn,
  init: RequestInit | undefined,
  redact: (s: string) => string,
  tolerant: boolean,
  html = false,
): Promise<{
  slots: ({ buffer: Buffer; payload: PayloadDigest } | undefined)[];
  failures: number;
}> {
  assertDenseUrls(urls);
  const slots = new Array<{ buffer: Buffer; payload: PayloadDigest } | undefined>(urls.length);
  let failures = 0;
  let cursor = 0;
  const { signal: caller, ...options } = init ?? {};
  const batch = !tolerant && urls.length > 1 ? new AbortController() : undefined;
  const signal =
    batch && caller ? AbortSignal.any([batch.signal, caller]) : (batch?.signal ?? caller);
  // Keep the fast arrayBuffer path for batch-only cancellation. Callers
  // can also interrupt a body returned by an unguarded transport.
  const send: FetchFn =
    batch && !caller
      ? (url, request) => fetchFn(url, { ...request, signal: batch.signal })
      : fetchFn;
  const request = caller ? { ...options, signal } : options;
  async function worker(): Promise<void> {
    while (!signal?.aborted && cursor < urls.length) {
      const i = cursor++;
      const url = urls[i];
      if (url === undefined) {
        throw new Error(`missing URL at index ${i}`);
      }
      try {
        const { buffer, payload } = await fetchOne(url, send, request, undefined, false, redact);
        if (!html && looksLikeHtml(buffer)) {
          throw new Error("returned an HTML page, not feed data");
        }
        slots[i] = { buffer, payload };
      } catch (err) {
        caller?.throwIfAborted();
        if (!tolerant) {
          batch?.abort(err);
          throw err;
        }
        failures++;
        coreLog.warn(
          `[ingest] item fetch failed (${redact(redactUrl(url))}):`,
          redact(fetchErrorText(err)),
        );
      }
    }
  }
  const workers = Promise.all(
    Array.from({ length: Math.min(FANOUT_CONCURRENCY, urls.length) }, () => worker()),
  );
  // A sibling abort must not replace the first worker's rejection.
  await abortable(workers, caller);
  return { slots, failures };
}

/**
 * Fetches each URL, keeping order. Without `tolerant` the first failure rejects
 * the role and no further item is requested; with it a failed item is skipped,
 * and the role fails only when every item did.
 */
async function fetchEach(
  urls: string[],
  fetchFn: FetchFn,
  init: RequestInit | undefined,
  redact: (s: string) => string,
  tolerant: boolean,
): Promise<ItemsFetch> {
  const { slots, failures } = await fetchSlots(urls, fetchFn, init, redact, tolerant);
  const done = slots.flatMap((s, i) => {
    const url = urls[i];
    return s && url !== undefined ? [{ ...s, url }] : [];
  });
  if (urls.length > 0 && done.length === 0) {
    throw new Error(`all ${urls.length} item requests failed`);
  }
  return {
    bodyFreshness: "acquired",
    buffers: done.map((s) => s.buffer),
    urls: done.map((s) => s.url),
    payloads: done.map((s) => s.payload),
    failures,
    total: urls.length,
  };
}

/**
 * Fetches the items not kept, and keeps every item fetched. An item is asked
 * again once `stale` says its kept copy is, and a kept copy stands in for an
 * item whose request failed. The items kept for the next poll are exactly the
 * ones `urls` names. The role fails when there were requests and every one
 * failed with no kept copy to stand in.
 */
async function fetchKeeping(
  urls: readonly { url: string; version?: string }[],
  stale: (url: string, version: string | undefined, kept: KeptItem) => boolean,
  kept: KeptItems | undefined,
  at: number,
  fetchFn: FetchFn,
  init: RequestInit | undefined,
  redact: (s: string) => string,
  tolerant: boolean,
  html: boolean,
): Promise<ItemsFetch & { kept: Map<string, KeptItem>; standIns: number }> {
  const due = urls.filter(({ url, version }) => {
    const prior = kept?.get(url);
    return prior === undefined || stale(url, version, prior);
  });
  const { slots, failures } = await fetchSlots(
    due.map((d) => d.url),
    fetchFn,
    init,
    redact,
    tolerant,
    html,
  );
  const answers = new Map(due.map((d, i) => [d.url, slots[i]] as const));
  if (due.length > 0 && failures === due.length && due.every((d) => !kept?.has(d.url))) {
    throw new Error(`all ${due.length} item requests failed`);
  }
  const next = new Map<string, KeptItem>();
  const buffers: Buffer[] = [];
  const answered: string[] = [];
  let standIns = 0;
  let bodyFreshness: "acquired" | "held" = "acquired";
  for (const { url, version } of urls) {
    const answer = answers.get(url);
    if (answer) {
      const repeated = version !== undefined && kept?.get(url)?.version === version;
      next.set(url, {
        ...(version !== undefined ? { version } : {}),
        ...(repeated ? { confirmed: true } : {}),
        at,
        body: await holdPayload(answer.buffer),
      });
      buffers.push(answer.buffer);
      answered.push(url);
      continue;
    }
    const prior = kept?.get(url);
    if (prior) {
      bodyFreshness = "held";
      next.set(url, prior);
      buffers.push(await heldBuffer(prior.body));
      answered.push(url);
      if (answers.has(url)) standIns++;
    }
  }
  const fetched = slots.filter((s) => s !== undefined);
  return {
    bodyFreshness,
    buffers,
    urls: answered,
    payloads: fetched.map((s) => s.payload),
    responses: fetched.map((s) => s.buffer),
    failures,
    total: due.length,
    kept: next,
    standIns,
  };
}

/**
 * The links one walk level finds in its listings: group 1 of each match the
 * href (`&amp;` read as `&`), resolved against the listing's URL, group 2 the
 * entry's version when the pattern has one. A link is followed only when it
 * lies below the listing's directory on the same origin: never to another
 * host, the parent or a sibling. Each URL once, in the order found.
 */
function listedLinks(
  pattern: string,
  listings: readonly { buffer: Buffer; url: string }[],
): { url: string; version?: string }[] {
  const found = new Map<string, string | undefined>();
  const re = new RegExp(pattern, "g");
  for (const listing of listings) {
    const base = new URL(listing.url);
    const dir = base.pathname.slice(0, base.pathname.lastIndexOf("/") + 1);
    for (const match of listing.buffer.toString("utf8").matchAll(re)) {
      const href = match[1]?.replaceAll("&amp;", "&");
      if (!href) continue;
      let target: URL;
      try {
        target = new URL(href, base);
      } catch {
        continue;
      }
      target.hash = "";
      const below =
        target.origin === base.origin &&
        target.pathname.startsWith(dir) &&
        target.pathname.length > dir.length;
      if (below && !found.has(target.href)) found.set(target.href, match[2]);
    }
  }
  return [...found].map(([url, version]) => (version === undefined ? { url } : { url, version }));
}

/**
 * Walks directory listings down from the source role's payloads, one level
 * per `links` pattern; the last level's items are the role's payloads. A
 * listing with a version is listed again when its version changes and once
 * more on the next walk, skipped only after the same version was seen twice
 * (a minute-resolution version can hide a write in the minute it was read);
 * one without a version on every walk (only listing it shows what changed below). A last
 * level item is fetched again only when its version changes, and without one
 * never while it is listed. Every response is kept, so a listing or file that
 * fails stands in from its last answer. A listing that matches no link fails
 * too, its kept copy standing in. The walked files are the role's whole
 * snapshot: only a failure nothing stood in for counts, and it leaves the
 * result partial, its subtree missing.
 */
async function fetchWalk(
  links: readonly string[],
  sources: readonly { buffer: Buffer; url: string }[],
  kept: KeptItems | undefined,
  at: number,
  fetchFn: FetchFn,
  init: RequestInit | undefined,
  redact: (s: string) => string,
  tolerant: boolean,
  revalidateSec?: number,
  maxItems?: number,
): Promise<ItemsFetch> {
  let listings = sources;
  const next = new Map<string, KeptItem>();
  const payloads: PayloadDigest[] = [];
  const responses: Buffer[] = [];
  let failures = 0;
  let bodyFreshness: "acquired" | "held" = "acquired";
  let total = 0;
  for (const [level, pattern] of links.entries()) {
    const last = level === links.length - 1;
    const read: { buffer: Buffer; url: string }[] = [];
    for (const listing of listings) {
      if (listedLinks(pattern, [listing]).length > 0) {
        read.push(listing);
        // A source listing is kept here too, so it can stand in for an empty answer.
        if (level === 0) next.set(listing.url, { at, body: await holdPayload(listing.buffer) });
        continue;
      }
      // A listing that names nothing below it is not an empty level (the
      // Datamart has none) but a page in its place: a maintenance page, a
      // renamed tree. It fails like a request that failed.
      const prior = kept?.get(listing.url);
      const copy = prior && { buffer: await heldBuffer(prior.body), url: listing.url };
      const message = `[ingest] listing matched no link (${redact(redactUrl(listing.url))})`;
      if (prior && copy && listedLinks(pattern, [copy]).length > 0) {
        coreLog.warn(`${message}: its kept copy stands in`);
        bodyFreshness = "held";
        read.push(copy);
        next.set(listing.url, prior);
        continue;
      }
      next.delete(listing.url);
      if (!tolerant)
        throw new Error(`a listing matched no link (${redact(redactUrl(listing.url))})`);
      coreLog.warn(message);
      failures++;
      // A source listing was no request of the walk's.
      if (level === 0) total++;
    }
    const items = listedLinks(pattern, read);
    if (maxItems !== undefined && items.length > maxItems)
      throw new Error(`walk exceeds ${maxItems} items`);
    const found = await fetchKeeping(
      items,
      (_url, version, prior) =>
        version === undefined
          ? !last
          : prior.version !== version ||
            (!last && prior.confirmed !== true) ||
            (revalidateSec !== undefined && at - prior.at >= revalidateSec * 1000),
      kept,
      at,
      fetchFn,
      last ? init : listingInit(init),
      redact,
      tolerant,
      !last,
    );
    if (found.bodyFreshness === "held") bodyFreshness = "held";
    for (const [url, item] of found.kept) next.set(url, item);
    payloads.push(...found.payloads);
    responses.push(...(found.responses ?? []));
    // A failure a kept copy stood in for leaves nothing out of the snapshot.
    failures += found.failures - found.standIns;
    total += found.total;
    listings = found.buffers.flatMap((buffer, i) => {
      const url = found.urls[i];
      return url !== undefined ? [{ buffer, url }] : [];
    });
  }
  return {
    bodyFreshness,
    buffers: listings.map((l) => l.buffer),
    urls: listings.map((l) => l.url),
    payloads,
    responses,
    failures,
    total,
    kept: next,
  };
}

/** Whether another endpoint of the feed walks this role's payloads as directory listings. */
export function walkedRole(feed: CatalogFeed, role: string): boolean {
  return Object.values(feed.endpoints).some(
    (endpoint) => endpoint.each?.role === role && endpoint.each.links !== undefined,
  );
}

/**
 * Executes a per-item (`each`) endpoint: either walking directory listings from
 * `opts.eachSource` or expanding per-record item URLs with optional `keepSec`
 * retention across polls.
 */
export async function fetchEndpointEach(
  feed: CatalogFeed,
  role: string,
  endpoint: FeedEndpoint,
  each: EachSpec,
  opts: FetchOptions,
  credentials: CredentialValues,
  at: number,
  fetchFn: FetchFn,
  redact: (s: string) => string,
): Promise<FetchResult> {
  if (!opts.eachSource) {
    throw new Error(`each: no ${each.role} payload to read ids from`);
  }
  const tolerant = endpoint.fanout === "tolerant";
  const init = {
    ...requestInit(feed, role, credentials, undefined, at),
    signal: opts.signal,
  };
  if (each.links !== undefined) {
    const sourceUrls = opts.eachSourceUrls;
    if (sourceUrls === undefined || sourceUrls.length !== opts.eachSource.length) {
      throw new Error(`each: no URLs for the ${each.role} payloads to walk from`);
    }
    const sources: { buffer: Buffer; url: string }[] = [];
    for (let i = 0; i < opts.eachSource.length; i++) {
      if (!(i in opts.eachSource) || !(i in sourceUrls)) {
        throw new Error(`each: missing ${each.role} payload or URL at index ${i}`);
      }
      const buffer = opts.eachSource[i];
      const url = sourceUrls[i];
      if (buffer === undefined || url === undefined) {
        throw new Error(`each: missing ${each.role} payload or URL at index ${i}`);
      }
      assertProviderMethod(url, true);
      sources.push({ buffer, url });
    }
    return fanoutResult(
      await fetchWalk(
        each.links,
        sources,
        feed.rawRetention === "none" ? undefined : opts.kept,
        at,
        fetchFn,
        init,
        redact,
        tolerant,
        each.revalidateSec,
        each.maxItems,
      ),
    );
  }
  const { items, refused } = eachItems(each, opts.eachSource);
  if (refused > 0) {
    coreLog.warn(`[ingest] ${feed.id}: ${role}: ${refused} items refused (not a plain path)`);
  }
  const urls = items.map((item) => resolveEachUrl(feed, role, item, credentials, at));
  if (each.keepSec === undefined || feed.rawRetention === "none") {
    return fanoutResult(await fetchEach(urls, fetchFn, init, redact, tolerant));
  }
  const keepMs = each.keepSec * 1000;
  return fanoutResult(
    await fetchKeeping(
      urls.map((url) => ({ url })),
      (_url, _version, prior) => at - prior.at >= keepMs,
      opts.kept,
      at,
      fetchFn,
      init,
      redact,
      tolerant,
      false,
    ),
  );
}
