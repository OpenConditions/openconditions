import type { FeedEndpoint, FetchFn } from "./catalog/types.js";
import type { PayloadDigest } from "./digest.js";
import { continuationOf, PageCoverage } from "./fetch-coverage.js";
import { askedSince, fetchOne } from "./fetch-transport.js";
import type { FetchResult, FetchState } from "./fetch-types.js";
import { epochOf, utcInstant } from "./instants.js";
import { getPath } from "./layouts/row.js";
import { nextLinkTarget } from "./link-header.js";
import { redactUrl } from "./redact.js";

/** Default ceiling on pages a single paginated feed fetches per cycle. */
export const DEFAULT_MAX_PAGES = 100;

/** How far before the latest time received a walk by time asks on from. */
const SINCE_OVERLAP_MS = 60_000;

type Pagination = NonNullable<FeedEndpoint["pagination"]>;
/** Paging by a link each page gives to the next. */
type LinkPagination = Extract<Pagination, { mode: "link" }>;
/** Paging by the latest time of the records received. */
type SincePagination = Extract<Pagination, { mode: "since" }>;
/** Paging by an offset or page number the client counts. */
type CountedPagination = Exclude<Pagination, LinkPagination | SincePagination>;

/** Whether each page is asked for by what the one before it says, so a refused page loses them all. */
export const pagesInSequence = (pagination: Pagination | undefined): boolean =>
  pagination?.mode === "link" || pagination?.mode === "since";

/** What a paged role gave: its pages, and why its lists may lack a record, if they may. */
interface Pages {
  buffers: Buffer[];
  urls: string[];
  payloads: PayloadDigest[];
  incomplete?: string;
}

const arcgisCycles = new WeakMap<
  FetchState,
  Map<string, { active: boolean; next: number; failures: number }>
>();

function parsePage(buffer: Buffer): unknown {
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("pagination: page body is not valid JSON");
  }
}

/**
 * The records at a dotted path. Even a terminal page needs an array. For JSON
 * converted from XML, a lone object is one record and a missing collection
 * after the first page an empty list.
 */
function recordsAt(
  doc: unknown,
  path: string,
  lists: { xml: boolean; firstPage: boolean },
): unknown[] {
  const emptyAllowed = lists.xml && !lists.firstPage;
  let node: unknown = doc;
  for (const key of path.split(".")) {
    if (node == null || typeof node !== "object") {
      if (emptyAllowed && (node === undefined || node === "")) return [];
      throw new Error(`pagination: missing collection ${path}`);
    }
    node = (node as Record<string, unknown>)[key];
  }
  if (Array.isArray(node)) return node;
  if (lists.xml && node !== null && typeof node === "object") return [node];
  if (emptyAllowed && (node === undefined || node === "")) return [];
  throw new Error(`pagination: expected array at ${path}`);
}

/**
 * Append `param=offset` to a URL, choosing `?`/`&`. The offset param name is
 * emitted verbatim (OData wants a literal `$skip`, which URLSearchParams would
 * percent-encode to `%24skip`).
 */
function withOffset(baseUrl: string, param: string, offset: number): string {
  const sep = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${sep}${param}=${offset}`;
}

/**
 * Paginates each base URL: fetches `$skip=0`, `$skip=pageSize`, … (or, in page
 * mode, `pageNo=firstPage`, `firstPage+1`, …) until a page returns fewer than
 * `pageSize` records (the last page) or `maxPages` is reached, pushing each
 * non-empty page body as its own buffer (the parser runs per-buffer and
 * `runSource` concatenates the results). A failed page fetch
 * throws — all-or-nothing, like the static multi-URL path — so a partial set
 * never reaches the atomic swap and prunes rows for the pages that didn't load.
 * So do pages that contradict each other or the total they report. A list that
 * may lack a record is given with the reason ({@link PageCoverage}).
 */
async function fetchPaginated(
  baseUrls: string[],
  feedId: string,
  pg: CountedPagination,
  init: RequestInit | undefined,
  fetchFn: FetchFn,
  redact: (s: string) => string,
  changes: boolean,
): Promise<Pages> {
  if (
    pg.arcgis &&
    (pg.pageSize > 500 ||
      (pg.maxPages ?? DEFAULT_MAX_PAGES) > 10 ||
      pg.recordsPath !== "features" ||
      pg.mode === "page")
  )
    throw new Error("pagination: ArcGIS requires bounded feature offsets");
  const recordsPath = pg.recordsPath ?? "value";
  const maxPages = pg.maxPages ?? DEFAULT_MAX_PAGES;
  const out: Buffer[] = [];
  const urls: string[] = [];
  const payloads: PayloadDigest[] = [];
  const doubts: string[] = [];
  for (const baseUrl of baseUrls) {
    let reachedEnd = false;
    let offset = 0;
    let previousId = -Infinity;
    let bytes = 0;
    const deadline = Date.now() + 60_000;
    const coverage = new PageCoverage(feedId, { changes, idPath: pg.idPath });
    for (let page = 0; page < maxPages; page++) {
      const value =
        pg.mode === "page" ? (pg.firstPage ?? 1) + page : pg.arcgis ? offset : page * pg.pageSize;
      const url = withOffset(baseUrl, pg.skipParam, value);
      if (pg.arcgis && Date.now() >= deadline) throw new Error("pagination: deadline exceeded");
      const pageInit = pg.arcgis
        ? {
            ...init,
            signal: AbortSignal.any([
              ...(init?.signal ? [init.signal] : []),
              AbortSignal.timeout(Math.max(1, deadline - Date.now())),
            ]),
          }
        : init;
      const { buffer, payload } = await fetchOne(url, fetchFn, pageInit, undefined, false, redact);
      bytes += buffer.length;
      if (pg.arcgis && bytes > 10 * 1024 * 1024) throw new Error("pagination: byte limit exceeded");
      const doc = parsePage(buffer) as Record<string, unknown> & {
        properties?: { exceededTransferLimit?: unknown };
      };
      const records = recordsAt(doc, recordsPath, {
        xml: pg.xmlLists === true,
        firstPage: page === 0,
      });
      const count = records.length;
      // ArcGIS can return a short page while still reporting truncation. Such
      // a page cannot prove completeness; offset advancement would skip rows.
      if (!pg.xmlLists && !pg.arcgis) {
        if (doc?.error) throw new Error(`pagination: ${feedId} provider returned an error page`);
        if (recordsPath === "features" && doc?.type !== "FeatureCollection") {
          throw new Error(`pagination: ${feedId} expected a GeoJSON FeatureCollection`);
        }
        const limited =
          doc?.exceededTransferLimit === true || doc?.properties?.exceededTransferLimit === true;
        if (limited && count < pg.pageSize) {
          throw new Error(`pagination: ${feedId} short page exceeded transfer limit`);
        }
      }
      let more: boolean | undefined;
      if (pg.arcgis) {
        if (
          doc["error"] !== undefined ||
          (doc["exceededTransferLimit"] !== undefined &&
            typeof doc["exceededTransferLimit"] !== "boolean")
        )
          throw new Error("pagination: invalid ArcGIS response");
        more = doc["exceededTransferLimit"] as boolean | undefined;
        if (count > pg.pageSize || (count === 0 && more === true))
          throw new Error("pagination: ArcGIS made no progress");
        for (const feature of doc[recordsPath] as { attributes?: { OBJECTID?: unknown } }[]) {
          const id = feature?.attributes?.OBJECTID;
          if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= previousId)
            throw new Error("pagination: nonmonotonic OBJECTID");
          previousId = id;
        }
        offset += count;
      }
      coverage.page(records, pg.totalPath === undefined ? undefined : totalAt(doc, pg.totalPath));
      if (count > 0 || pg.arcgis) {
        out.push(buffer);
        urls.push(url);
        payloads.push(payload);
      }
      if (more === false || (more === undefined && count < pg.pageSize)) {
        reachedEnd = true;
        break;
      }
    }
    if (!reachedEnd) {
      throw new Error(`pagination: ${feedId} reached maxPages=${maxPages} without a terminal page`);
    }
    doubts.push(...[coverage.finish()].filter((doubt) => doubt !== undefined));
  }
  return { buffers: out, urls, payloads, ...incompleteOf(doubts) };
}

const incompleteOf = (doubts: readonly string[]): Pick<Pages, "incomplete"> =>
  doubts.length > 0 ? { incomplete: doubts.join("; ") } : {};

/** The total a page states at `path` of its body. */
function totalAt(doc: unknown, path: string): number {
  const value = getPath(doc, path);
  if (value === null || value === undefined) throw new Error(`pagination: no total at ${path}`);
  return totalOf(value);
}

function totalOf(value: unknown): number {
  const total =
    typeof value === "number" ? value : /^\s*\d+\s*$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new Error("pagination: the reported total is not a count");
  }
  return total;
}

/**
 * Paginates each base URL by the link each page gives to the next: the
 * `rel="next"` target of its `Link` header (RFC 8288), as OCPI's transport
 * prescribes, or the URL at `nextPath` in its body. A server may cap the page
 * size or return fewer records than asked on any page, so neither the page
 * size nor a short page says anything; a page that names no next page is the
 * last. Then the records received must prove the whole list against the totals
 * the pages reported (`X-Total-Count`, or the number at `totalPath`): see
 * {@link PageCoverage}. A total that grew while paging is met by the records on
 * the later pages; one that fell is not. A link is followed only where it
 * continues the list the feed asked for ({@link continuationOf}); any other,
 * one already fetched, or a next page still named after `maxPages` fails the
 * fetch, all-or-nothing like the offset paging.
 */
async function fetchLinked(
  baseUrls: string[],
  feedId: string,
  pg: LinkPagination,
  init: RequestInit | undefined,
  fetchFn: FetchFn,
  redact: (s: string) => string,
  changes: boolean,
): Promise<Pages> {
  const recordsPath = pg.recordsPath ?? "data";
  const maxPages = pg.maxPages ?? DEFAULT_MAX_PAGES;
  const out: Buffer[] = [];
  const urls: string[] = [];
  const payloads: PayloadDigest[] = [];
  const doubts: string[] = [];
  const shown = (url: string) => redact(redactUrl(url));
  for (const baseUrl of baseUrls) {
    const base = new URL(baseUrl);
    const coverage = new PageCoverage(feedId, { changes, idPath: pg.idPath });
    const fetched = new Set<string>();
    let url: string | undefined = baseUrl;
    for (let page = 0; url !== undefined; page++) {
      if (page === maxPages) {
        throw new Error(
          `pagination: ${feedId} reached maxPages=${maxPages} without a terminal page`,
        );
      }
      fetched.add(url);
      const { buffer, payload, headers } = await fetchOne(
        url,
        fetchFn,
        // The link was checked, not where a redirect of it would lead.
        page === 0 ? init : { ...init, redirect: "error" },
        undefined,
        false,
        redact,
      );
      const doc = parsePage(buffer);
      const records = recordsAt(doc, recordsPath, { xml: false, firstPage: true });
      if (records.length > 0) {
        out.push(buffer);
        urls.push(url);
        payloads.push(payload);
      }
      const counted = headers.get("x-total-count");
      coverage.page(
        records,
        pg.totalPath !== undefined
          ? totalAt(doc, pg.totalPath)
          : counted === null
            ? undefined
            : totalOf(counted),
      );
      const target =
        pg.nextPath === undefined ? nextLinkTarget(headers.get("link")) : getPath(doc, pg.nextPath);
      if (target === undefined || target === null || target === "") {
        url = undefined;
        continue;
      }
      if (typeof target !== "string") {
        throw new Error(`pagination: no URL at ${pg.nextPath}`);
      }
      let next: URL;
      try {
        next = new URL(target, url);
      } catch {
        throw new Error(`pagination: next page link is not a URL after ${shown(url)}`);
      }
      // The feed's credentials travel with every page: only to its own origin.
      const continuation = continuationOf(base, new URL(url), next, records.length);
      if ("issue" in continuation) {
        throw new Error(`pagination: next page link ${continuation.issue} after ${shown(url)}`);
      }
      coverage.passes(continuation.passes);
      if (fetched.has(next.toString())) {
        throw new Error(`pagination: next page link repeats ${shown(next.toString())}`);
      }
      url = next.toString();
    }
    doubts.push(...[coverage.finish()].filter((doubt) => doubt !== undefined));
  }
  return { buffers: out, urls, payloads, ...incompleteOf(doubts) };
}

/**
 * Pages through a list that answers the records its server received since the
 * time in `param`, in the order it received them and at most `pageSize`, with
 * no sign that it left out the rest: the newest. The server's own time of
 * receipt is not in the answer, but a record is not received before it
 * happened, so the latest time at `timePath` among its records is no later
 * than the receipt of its last one, and asking on from there skips nothing.
 * When an answer is full, the next one is asked for since a minute before
 * that time, so that many records come again and one that changes between the
 * two requests does not part them; since that time itself where the minute
 * would not lead past the time asked for. An answer that is not full is the
 * last.
 *
 * Where a publisher's clock runs ahead, a record's time can lie after its
 * receipt. A time still to come is left out, and the latest of the others is
 * still a safe one to ask on from: an earlier time only repeats more. For one
 * that has come, an answer after the first must repeat a record of the one
 * before it, as one asked for from a receipt they share does: else what was
 * received between the two is unknown. That, a time to start from that is
 * still to come (its empty answer would look like a complete one), a full
 * answer whose records give no time or none later than the one asked for, and
 * a full answer after `maxPages` fail the fetch, all-or-nothing like the other
 * modes. The answers stay in request order, so a repeated record's latest
 * state comes last.
 */
async function fetchSince(
  baseUrls: string[],
  feedId: string,
  pg: SincePagination,
  init: RequestInit | undefined,
  fetchFn: FetchFn,
  redact: (s: string) => string,
): Promise<Pages> {
  const recordsPath = pg.recordsPath ?? "data";
  const maxPages = pg.maxPages ?? DEFAULT_MAX_PAGES;
  const out: Buffer[] = [];
  const urls: string[] = [];
  const payloads: PayloadDigest[] = [];
  for (const baseUrl of baseUrls) {
    const start = epochOf(new URL(baseUrl).searchParams.get(pg.param));
    if (start === undefined) throw new Error(`pagination: ${feedId} has no time in ${pg.param}`);
    if (start > Date.now()) {
      throw new Error(`pagination: ${feedId} starts at a time still to come in ${pg.param}`);
    }
    let since: number = start;
    let url = baseUrl;
    let before: ReadonlySet<string> | undefined;
    for (let page = 0; ; page++) {
      if (page === maxPages) {
        throw new Error(
          `pagination: ${feedId} reached maxPages=${maxPages} without a terminal page`,
        );
      }
      const { buffer, payload } = await fetchOne(url, fetchFn, init, undefined, false, redact);
      const doc = parsePage(buffer);
      const records = recordsAt(doc, recordsPath, { xml: false, firstPage: true });
      const count = records.length;
      const asked = utcInstant(new Date(since));
      if (before !== undefined && !records.some((r) => before?.has(JSON.stringify(r)))) {
        throw new Error(
          `pagination: ${feedId} repeats no record of the page before since ${asked}, so some may be missing`,
        );
      }
      if (count > 0) {
        out.push(buffer);
        urls.push(url);
        payloads.push(payload);
      }
      if (count < pg.pageSize) break;
      const now = Date.now();
      let latest: number | undefined;
      for (const record of records) {
        const at = epochOf(getPath(record, pg.timePath));
        if (at !== undefined && at <= now && at > (latest ?? -Infinity)) latest = at;
      }
      if (latest === undefined) {
        throw new Error(
          `pagination: ${feedId} has a full page and no record with a time at ${pg.timePath} that has come`,
        );
      }
      const second = Math.floor(latest / 1000) * 1000;
      const next = second - SINCE_OVERLAP_MS > since ? second - SINCE_OVERLAP_MS : second;
      if (next <= since) {
        throw new Error(
          `pagination: ${feedId} has a full page that does not advance past ${asked}`,
        );
      }
      since = next;
      url = askedSince(baseUrl, pg.param, since);
      before = new Set(records.map((r) => JSON.stringify(r)));
    }
  }
  return { buffers: out, urls, payloads };
}

/**
 * Fetches a paginated endpoint (offset/page, link or since mode), enforcing ArcGIS
 * per-endpoint cycle backoff and `Retry-After` tracking where configured.
 */
export async function fetchEndpointPagination(
  feedId: string,
  role: string,
  endpoint: FeedEndpoint,
  pagination: Pagination,
  baseUrls: string[],
  buildInit: () => RequestInit | undefined,
  state: FetchState,
  at: number,
  fetchFn: FetchFn,
  redact: (s: string) => string,
  /** The role lists changes, whose pages may overlap, not a snapshot. */
  changes: boolean,
): Promise<FetchResult> {
  if (baseUrls.length === 0) {
    return { status: "no-endpoint", reason: "missing-configuration", validatedAtNetwork: false };
  }
  const init = buildInit();
  let cycles = arcgisCycles.get(state);
  if (!cycles) {
    cycles = new Map();
    arcgisCycles.set(state, cycles);
  }
  const cycleKey = `${feedId}#${role}`;
  const cycle =
    pagination.mode !== "link" && pagination.mode !== "since" && pagination.arcgis
      ? (cycles.get(cycleKey) ?? { active: false, next: 0, failures: 0 })
      : undefined;
  if (cycle && (cycle.active || at < cycle.next))
    throw new Error("ArcGIS cycle backoff or active request");
  let retryAt = 0;
  const cycleFetch: FetchFn = cycle
    ? async (...args) => {
        const response = await fetchFn(...args);
        const retry = response.headers.get("Retry-After");
        if (retry && (response.status === 429 || response.status === 503)) {
          const seconds = /^\d+$/.test(retry) ? Number(retry) : undefined;
          retryAt = Math.max(
            retryAt,
            seconds === undefined ? Date.parse(retry) || 0 : Date.now() + seconds * 1000,
          );
        }
        return response;
      }
    : fetchFn;
  if (cycle) {
    cycle.active = true;
    cycles.set(cycleKey, cycle);
  }
  let pages: Awaited<ReturnType<typeof fetchPaginated>>;
  try {
    pages =
      pagination.mode === "link"
        ? await fetchLinked(baseUrls, feedId, pagination, init, cycleFetch, redact, changes)
        : pagination.mode === "since"
          ? await fetchSince(baseUrls, feedId, pagination, init, cycleFetch, redact)
          : await fetchPaginated(baseUrls, feedId, pagination, init, cycleFetch, redact, changes);
    if (cycle) cycle.failures = 0;
  } catch (error) {
    if (cycle) cycle.failures = Math.min(cycle.failures + 1, 6);
    throw error;
  } finally {
    if (cycle) {
      cycle.active = false;
      cycle.next = Math.max(
        retryAt,
        at + Math.max(120, endpoint.cadenceSec) * 1000 * 2 ** cycle.failures,
      );
    }
  }
  return {
    status: "fetched",
    accept: () => {},
    ...pages,
    validatedAtNetwork: true,
    partitions: { succeeded: baseUrls.length, failed: 0, total: baseUrls.length },
  };
}
