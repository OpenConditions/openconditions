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
    url.searchParams
      .getAll(name)
      .flatMap((value) => (epochOf(value) === undefined ? value.split(",") : [value]))
      .map((value) => epochOf(value) ?? value)
      .sort(),
  );

const pathOf = (url: URL) => url.pathname.replace(/\/+$/, "");

/** The whole number a place parameter holds, undefined without one. */
function placeOf(url: URL, name: string): number | undefined {
  const value = url.searchParams.get(name);
  return value !== null && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
}

/** What a link to the next page is: why it is none, or how many places of the list it passes over. */
export type Continuation = { issue: string } | { passes: number };

/**
 * Judges whether `next` is the page after `url` of the list `base` asks for, of
 * which `count` records came. It has to ask for the same resource of the same
 * origin with the same filters, and its place has to follow from what came: the
 * record after the last one, or the end of the page that was asked for, whose
 * rest the publisher then left out without a word. That many places nothing
 * accounts for but a total. Asked before the request: an answer to the wrong
 * question must not be fetched, let alone counted.
 */
export function continuationOf(base: URL, url: URL, next: URL, count: number): Continuation {
  if (next.origin !== base.origin) return { issue: "leads to another origin" };
  if (pathOf(next) !== pathOf(base)) return { issue: "leads to another resource" };
  for (const name of new Set([...base.searchParams.keys(), ...next.searchParams.keys()])) {
    if (PLACE_PARAMS.has(name)) {
      if (next.searchParams.getAll(name).length > 1) return { issue: `states ${name} twice` };
      if (next.searchParams.has(name) && placeOf(next, name) === undefined) {
        return { issue: `names as its ${name} no whole number` };
      }
    } else if (valuesOf(base, name) !== valuesOf(next, name)) {
      return { issue: `does not keep the filter ${name}` };
    }
  }
  const page = placeOf(next, "page");
  if (page !== undefined) {
    // The first page is 0 or 1, where the list was asked for without one.
    const before = placeOf(url, "page");
    const expected = before === undefined ? [1, 2] : [before + 1];
    if (!expected.includes(page)) {
      return { issue: page > (before ?? 0) ? "skips pages" : "repeats a page" };
    }
  }
  const before = placeOf(url, "offset");
  const offset = placeOf(next, "offset") ?? (before === undefined ? undefined : 0);
  if (offset === undefined) return { passes: 0 };
  const from = before ?? 0;
  if (offset <= from) return { issue: "repeats a page" };
  const passes = offset - (from + count);
  if (passes <= 0) return { passes: 0 };
  // A page may hold fewer records than its limit, and a server may lower the limit asked for.
  const limits = [placeOf(url, "limit"), placeOf(next, "limit")].filter((n) => n !== undefined);
  return offset <= from + Math.min(...limits, limits.length > 0 ? Infinity : 0)
    ? { passes }
    : { issue: "skips records" };
}

/** Where a record states its own id: one member, or all that tell it from another publisher's. */
export type IdPath = string | readonly string[];

/**
 * The evidence that the pages of one list gave all of it: distinct records by
 * the publisher's own identity, held against the totals it reports. A record
 * counts once, however often it comes.
 *
 * What contradicts itself throws: a record an earlier page gave already was
 * moved there by a change of the list, which may have moved another past the
 * reader, and a total the records do not reach says that some are missing. What
 * only leaves the matter open is a doubt ({@link finish}): the records are the
 * publisher's, but one that is not among them may still exist.
 *
 * A list of changes may overlap itself; it still has to reach the total.
 */
export class PageCoverage {
  readonly #seen = new Set<string>();
  /** Every record that came, and those that came again within their own page. */
  #came = 0;
  #repeated = 0;
  #unnamed = 0;
  /** The highest total a page reported, the last one, and how many pages reported one. */
  #highest = 0;
  #last = 0;
  #stated = 0;
  #changed = false;
  #pages = 0;
  /** Places between two pages no record came for. */
  #passed = 0;

  constructor(
    private readonly feedId: string,
    private readonly opts: { changes: boolean; idPath?: IdPath | undefined },
  ) {}

  /** Takes one page's records in; `total` is what the page says the whole list holds. */
  page(records: readonly unknown[], total: number | undefined): void {
    this.#pages++;
    if (total !== undefined) {
      if (this.#stated && this.#last !== total) this.#changed = true;
      this.#stated++;
      this.#highest = Math.max(this.#highest, total);
      this.#last = total;
    }
    const own = new Set<string>();
    for (const record of records) {
      const key = this.#keyOf(record);
      this.#came++;
      if (own.has(key)) this.#repeated++;
      else if (this.#seen.has(key)) {
        if (this.opts.changes) continue;
        throw new Error(`pagination: ${this.feedId} repeats a record of an earlier page`);
      }
      own.add(key);
    }
    for (const key of own) this.#seen.add(key);
  }

  /** The next page starts so many places after the last record that came. */
  passes(places: number): void {
    this.#passed += places;
  }

  /**
   * Throws unless the pages reach the totals they reported. Returns why the list
   * may still lack a record, where nothing proves that it does not.
   */
  finish(linked = false): string | undefined {
    const received = this.#seen.size;
    if (this.#stated > 0 && this.#stated < this.#pages) {
      throw new Error(`pagination: ${this.feedId} reports a total on some pages only`);
    }
    if (this.#stated > 0 && received < this.#highest) {
      // Nobody can tell a publisher that counts a record twice from one that gave
      // it in place of another.
      if (!this.opts.changes && this.#repeated > 0 && this.#came >= this.#highest) {
        return `${this.#repeated} of its ${this.#highest} records came twice, so others may be missing`;
      }
      throw new Error(
        `pagination: ${this.feedId} received ${received} of the ${this.#highest} records reported`,
      );
    }
    if (this.#stated > 0 && !this.opts.changes && received > this.#last) {
      throw new Error(
        `pagination: ${this.feedId} received ${received} records where ${this.#last} were reported`,
      );
    }
    if (this.#unnamed > 0) return `${this.#unnamed} records came without the id to tell them by`;
    if (this.#stated === 0 && this.#passed > 0) {
      return `its pages pass over ${this.#passed} places and it reports no total`;
    }
    if (linked) {
      // A missing Link header looks exactly like the end of a list. Only a
      // consistent count of distinct records can corroborate that boundary.
      if (this.#stated === 0) return "the linked list reports no total";
      if (this.#changed) return "the total changed while paging";
      if (received !== this.#last) return "the distinct records disagree with the total";
      if (!this.opts.changes && this.#repeated) return "the list repeats a record";
    }
    return undefined;
  }

  #keyOf(record: unknown): string {
    const { idPath } = this.opts;
    if (idPath !== undefined) {
      const ids = [idPath].flat().map((path) => getPath(record, path));
      if (ids.every((id) => typeof id === "string" || typeof id === "number")) {
        return `#${ids.length === 1 ? ids[0] : JSON.stringify(ids)}`;
      }
      this.#unnamed++;
    }
    // A national list's records as text would take as much memory as its pages.
    return createHash("sha256")
      .update(JSON.stringify(record) ?? "")
      .digest("base64");
  }
}
