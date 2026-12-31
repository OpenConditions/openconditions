import { createHash } from "node:crypto";
import { epochOf } from "./instants.js";
import { getPath } from "./layouts/row.js";

/**
 * The query parameters a link to the next page may set as it likes: they say
 * where in the list the page lies. Every other one is a filter, which decides
 * what the list holds.
 */
const PLACE_PARAMS: ReadonlySet<string> = new Set(["offset", "limit", "page"]);

/** A parameter's values, a comma list split and the order left out, instants by their time. */
const valuesOf = (url: URL, name: string): string =>
  JSON.stringify(
    [
      ...new Set(
        url.searchParams
          .getAll(name)
          .flatMap((value) => (epochOf(value) === undefined ? value.split(",") : [value]))
          .map((value) => String(epochOf(value) ?? value)),
      ),
    ].sort(),
  );

const pathOf = (url: URL) => url.pathname.replace(/\/+$/, "");

/** The whole number a place parameter holds, undefined without one. */
function placeOf(url: URL, name: string): number | undefined {
  const value = url.searchParams.get(name);
  return value !== null && /^\d+$/.test(value) ? Number(value) : undefined;
}

/**
 * Why `next` is no later page of the list `base` asks for, having read `count`
 * records at `url`: another origin or resource, a filter dropped, changed or
 * added, or a place that is not the one right after. Undefined when it is one.
 * Asked before the request: an answer to the wrong question must not be
 * fetched, let alone counted.
 */
export function continuationIssue(
  base: URL,
  url: URL,
  next: URL,
  count: number,
): string | undefined {
  if (next.origin !== base.origin) return "leads to another origin";
  if (pathOf(next) !== pathOf(base)) return "leads to another resource";
  for (const name of new Set([...base.searchParams.keys(), ...next.searchParams.keys()])) {
    if (PLACE_PARAMS.has(name)) {
      if (next.searchParams.getAll(name).length > 1) return `states ${name} twice`;
    } else if (valuesOf(base, name) !== valuesOf(next, name)) {
      return `does not keep the filter ${name}`;
    }
  }
  const offset = placeOf(next, "offset");
  if (offset === undefined) return undefined;
  const before = placeOf(url, "offset") ?? 0;
  if (offset <= before) return "repeats a page";
  // A page may hold fewer records than its limit, and a server may lower the limit asked for.
  const limits = [placeOf(url, "limit"), placeOf(next, "limit")].filter((n) => n !== undefined);
  return limits.length > 0 && offset > before + Math.max(count, Math.min(...limits))
    ? "skips records"
    : undefined;
}

/**
 * The evidence that the pages of one list gave all of it. A record an earlier
 * page gave already was moved there by a change of the list, which may have
 * moved another past the reader, so it counts once at most and is no part of
 * a snapshot at all. A list of changes may overlap itself; it still has to
 * reach the total. A repetition inside one page is the publisher's own.
 */
export class PageCoverage {
  readonly #seen = new Set<string>();
  /** The distinct records, by number. */
  #received = 0;
  /** The highest total a page reported, the last one, and how many pages reported one. */
  #highest = 0;
  #last = 0;
  #stated = 0;
  #pages = 0;

  constructor(
    private readonly feedId: string,
    private readonly opts: { changes: boolean; idPath?: string | undefined },
  ) {}

  /** Takes one page's records in; `total` is what the page says the whole list holds. */
  page(records: readonly unknown[], total: number | undefined): void {
    this.#pages++;
    if (total !== undefined) {
      this.#stated++;
      this.#highest = Math.max(this.#highest, total);
      this.#last = total;
    }
    const own = new Set<string>();
    for (const record of records) {
      const key = this.#keyOf(record);
      if (this.#seen.has(key)) {
        if (this.opts.changes) continue;
        throw new Error(`pagination: ${this.feedId} repeats a record of an earlier page`);
      }
      own.add(key);
      this.#received++;
    }
    for (const key of own) this.#seen.add(key);
  }

  /** Throws unless the pages reach the totals they reported. */
  finish(): void {
    if (this.#stated === 0) return;
    if (this.#stated < this.#pages) {
      throw new Error(`pagination: ${this.feedId} reports a total on some pages only`);
    }
    if (this.#received < this.#highest) {
      throw new Error(
        `pagination: ${this.feedId} received ${this.#received} of the ${this.#highest} records reported`,
      );
    }
    if (!this.opts.changes && this.#received > this.#last) {
      throw new Error(
        `pagination: ${this.feedId} received ${this.#received} records where ${this.#last} were reported`,
      );
    }
  }

  #keyOf(record: unknown): string {
    const { idPath } = this.opts;
    const id = idPath === undefined ? undefined : getPath(record, idPath);
    if (typeof id === "string" || typeof id === "number") return `#${id}`;
    // A national list's records as text would take as much memory as its pages.
    return createHash("sha256")
      .update(JSON.stringify(record) ?? "")
      .digest("base64");
  }
}
