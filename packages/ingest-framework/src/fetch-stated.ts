import { getPath } from "./layouts/row.js";
import { nextLinkTarget } from "./link-header.js";
import { jsonOf } from "./values.js";

/**
 * What an answer says of records it does not hold. A request without paging is
 * answered by one list, and many servers cut a list at a cap of their own or at
 * the number the request names. Most say so, each in its own way.
 */

/** Parameters by which a request names the most records it takes. */
const LIMIT_PARAMS: ReadonlySet<string> = new Set([
  "limit",
  "$limit",
  "$top",
  "count",
  "maxfeatures",
  "resultrecordcount",
  "numofrows",
  "per_page",
]);

/** Where servers state how many records a whole list has, and the list beside it. */
const TOTALS = [
  // WFS as GeoServer and MapServer write it, and OGC API Features.
  ["numberMatched", "features"],
  ["totalFeatures", "features"],
  // Opendatasoft.
  ["total_count", "results"],
  // CKAN.
  ["result.total", "result.records"],
] as const;

/** Where servers say with `true` that there is more: ArcGIS, and the portal of Victoria. */
const MORE = [
  "exceededTransferLimit",
  "properties.exceededTransferLimit",
  "nextPageDetails.hasMoreRecords",
] as const;

/** An answer has to hold one of these for its text to say anything of the kind. */
const MARKS = [
  ...new Set([...TOTALS.map(([total]) => total), ...MORE].map((path) => path.split(".").at(-1))),
  "next",
].map((name) => `"${name}"`);

type Rec = Record<string, unknown>;
const isRecord = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The most records a request asks for; undefined where it does not say. */
function limitOf(url: string): number | undefined {
  const params = URL.parse(url)?.searchParams;
  for (const [name, value] of params ?? []) {
    if (LIMIT_PARAMS.has(name.toLowerCase()) && /^[1-9]\d{0,9}$/.test(value)) return Number(value);
  }
  return undefined;
}

/** The lists of an answer: it itself, its members and theirs. */
function listsOf(doc: unknown): unknown[][] {
  const below = isRecord(doc) ? Object.values(doc) : [];
  const values = [doc, ...below, ...below.filter(isRecord).flatMap(Object.values)];
  return values.filter(Array.isArray);
}

/** The next page an answer's `Link` header names; a header nobody can read names none. */
function linkedNext(headers: Headers): string | undefined {
  try {
    return nextLinkTarget(headers.get("link"));
  } catch {
    return undefined;
  }
}

/**
 * Why an answer to a request without paging may lack records, by what it says
 * itself; undefined where it says nothing of the kind. Only JSON is looked at,
 * and read only where it has one of the words: XML readers hold their documents
 * to the numbers these state.
 */
export function statedMore(url: string, body: Buffer, headers?: Headers): string | undefined {
  if (headers && linkedNext(headers) !== undefined) {
    return "its answer names a next page";
  }
  const limit = limitOf(url);
  const counted = headers?.get("x-total-count") ?? undefined;
  const start = body.subarray(0, 64).toString("latin1").trimStart();
  if (!/^(?:\u00ef\u00bb\u00bf)?\s*[{[]/.test(start)) return undefined;
  if (limit === undefined && counted === undefined && !MARKS.some((mark) => body.includes(mark))) {
    return undefined;
  }
  const short = (held: number, total: number) =>
    `its answer holds ${held} of the ${total} records it states`;
  let doc: unknown;
  try {
    doc = jsonOf(body, "the answer");
  } catch {
    // Its reader says so.
    return undefined;
  }
  if (MORE.some((path) => getPath(doc, path) === true)) return "its answer says that there is more";
  for (const [at, listed] of TOTALS) {
    const [total, list] = [getPath(doc, at), getPath(doc, listed)];
    if (typeof total !== "number" || !Array.isArray(list)) continue;
    // A total that is met settles it, whatever else the answer names.
    return total > list.length ? short(list.length, total) : undefined;
  }
  const links = getPath(doc, "links");
  if (Array.isArray(links) && links.some((link) => isRecord(link) && link["rel"] === "next")) {
    return "its answer names a next page";
  }
  const longest = Math.max(0, ...listsOf(doc).map((list) => list.length));
  if (counted !== undefined && /^\d{1,15}$/.test(counted)) {
    return Number(counted) > longest ? short(longest, Number(counted)) : undefined;
  }
  return limit !== undefined && longest >= limit
    ? `its answer holds as many records as were asked for at most (${limit})`
    : undefined;
}
