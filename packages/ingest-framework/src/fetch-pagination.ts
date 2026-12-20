import type { FeedEndpoint, FetchFn } from "./catalog/types.js";
import { fetchOne } from "./fetch-transport.js";
import type { FetchResult, FetchState } from "./fetch-types.js";
import { getPath } from "./layouts/row.js";
import { nextLinkTarget } from "./link-header.js";
import type { PayloadDigest } from "./payload.js";
import { redactUrl } from "./redact.js";

/** Default ceiling on pages a single paginated feed fetches per cycle. */
const DEFAULT_MAX_PAGES = 100;

type Pagination = NonNullable<FeedEndpoint["pagination"]>;
/** Paging by a link each page gives to the next. */
type LinkPagination = Extract<Pagination, { mode: "link" }>;
/** Paging by an offset or page number the client counts. */
type CountedPagination = Exclude<Pagination, { mode: "link" }>;

const arcgisCycles = new WeakMap<
  FetchState,
  Map<string, { active: boolean; next: number; failures: number }>
>();

/**
 * Count the records at `path` (dot-separated) in a JSON page body. Throws when
 * the body is not JSON so a corrupt page fails the whole cycle (last-good
 * preserved) rather than silently ending pagination early. The collection must
 * exist and be an array, including on the terminal empty page, unless the
 * JSON is converted from XML (`xmlLists`): then a lone object is a list of
 * one, and a page after the first without the collection is an empty list.
 */
function countJsonRecords(
  buffer: Buffer,
  path: string,
  lists: { xml: boolean; firstPage: boolean },
): number {
  return countRecords(parsePage(buffer), path, lists);
}

function parsePage(buffer: Buffer): unknown {
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("pagination: page body is not valid JSON");
  }
}

function countRecords(
  doc: unknown,
  path: string,
  lists: { xml: boolean; firstPage: boolean },
): number {
  const emptyAllowed = lists.xml && !lists.firstPage;
  let node: unknown = doc;
  for (const key of path.split(".")) {
    if (node == null || typeof node !== "object") {
      if (emptyAllowed && (node === undefined || node === "")) return 0;
      throw new Error(`pagination: missing collection ${path}`);
    }
    node = (node as Record<string, unknown>)[key];
  }
  if (Array.isArray(node)) return node.length;
  if (lists.xml && node !== null && typeof node === "object") return 1;
  if (emptyAllowed && (node === undefined || node === "")) return 0;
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
 */
async function fetchPaginated(
  baseUrls: string[],
  feedId: string,
  pg: CountedPagination,
  init: RequestInit | undefined,
  fetchFn: FetchFn,
  redact: (s: string) => string,
): Promise<{ buffers: Buffer[]; urls: string[]; payloads: PayloadDigest[] }> {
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
  for (const baseUrl of baseUrls) {
    let reachedEnd = false;
    let offset = 0;
    let previousId = -Infinity;
    let bytes = 0;
    const deadline = Date.now() + 60_000;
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
      const count = countJsonRecords(buffer, recordsPath, {
        xml: pg.xmlLists === true,
        firstPage: page === 0,
      });
      // ArcGIS can return a short page while still reporting truncation. Such
      // a page cannot prove completeness; offset advancement would skip rows.
      if (!pg.xmlLists && !pg.arcgis) {
        const doc = JSON.parse(buffer.toString("utf8"));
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
        const doc = parsePage(buffer) as Record<string, unknown>;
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
  }
  return { buffers: out, urls, payloads };
}

/** The total a linked page reports: the number at `totalPath`, else its `X-Total-Count`. */
function reportedTotal(
  doc: unknown,
  headers: Headers,
  totalPath: string | undefined,
): number | undefined {
  const value = totalPath === undefined ? headers.get("x-total-count") : getPath(doc, totalPath);
  if (value === null || value === undefined) {
    if (totalPath !== undefined) throw new Error(`pagination: no total at ${totalPath}`);
    return undefined;
  }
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
 * last. Then the records received must reach the total the last page reports
 * (`X-Total-Count`, or the number at `totalPath`): fewer is a truncated set
 * and fails the fetch rather than prune rows. A total that grew while paging
 * is met by the records on the later pages. A next page on another origin, one
 * already fetched, or a next page still named after `maxPages` fails the
 * fetch too, all-or-nothing like the offset paging.
 */
async function fetchLinked(
  baseUrls: string[],
  feedId: string,
  pg: LinkPagination,
  init: RequestInit | undefined,
  fetchFn: FetchFn,
  redact: (s: string) => string,
): Promise<{ buffers: Buffer[]; urls: string[]; payloads: PayloadDigest[] }> {
  const recordsPath = pg.recordsPath ?? "data";
  const maxPages = pg.maxPages ?? DEFAULT_MAX_PAGES;
  const out: Buffer[] = [];
  const urls: string[] = [];
  const payloads: PayloadDigest[] = [];
  const shown = (url: string) => redact(redactUrl(url));
  for (const baseUrl of baseUrls) {
    const origin = new URL(baseUrl).origin;
    const fetched = new Set<string>();
    let url: string | undefined = baseUrl;
    let received = 0;
    let total: number | undefined;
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
        init,
        undefined,
        false,
        redact,
      );
      const doc = parsePage(buffer);
      const count = countRecords(doc, recordsPath, { xml: false, firstPage: true });
      if (count > 0) {
        out.push(buffer);
        urls.push(url);
        payloads.push(payload);
      }
      received += count;
      total = reportedTotal(doc, headers, pg.totalPath);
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
      if (next.origin !== origin) {
        throw new Error(`pagination: next page link leads to another origin after ${shown(url)}`);
      }
      if (fetched.has(next.toString())) {
        throw new Error(`pagination: next page link repeats ${shown(next.toString())}`);
      }
      url = next.toString();
    }
    if (total !== undefined && received < total) {
      throw new Error(
        `pagination: ${feedId} received ${received} of the ${total} records reported`,
      );
    }
  }
  return { buffers: out, urls, payloads };
}

/**
 * Fetches a paginated endpoint (offset/page or link mode), enforcing ArcGIS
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
    pagination.mode !== "link" && pagination.arcgis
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
        ? await fetchLinked(baseUrls, feedId, pagination, init, cycleFetch, redact)
        : await fetchPaginated(baseUrls, feedId, pagination, init, cycleFetch, redact);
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
    bodyFreshness: "acquired",
    validatedAtNetwork: true,
    partitions: { succeeded: baseUrls.length, failed: 0, total: baseUrls.length },
  };
}
