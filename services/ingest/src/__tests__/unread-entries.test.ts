import { slotFacts } from "@openconditions/importer-contract";
import { afterAll, describe, expect, it } from "vitest";
import type { DecodeResult } from "../importers/decode.js";
import { SLOTS } from "../importers/registry.js";
import { testImporters } from "./helpers/importers.js";
import { bodyOf, ledgerRun } from "./helpers/ledger-run.js";
import { SLOT_LEDGER } from "./ledger/ledger.js";

/**
 * Whoever changes the form of one field ends no record by it. So every record that goes
 * missing from a decode because an entry of the answer cannot be read has to be named by the
 * decode, or the entry counted among those that do not say which record they are of
 * (`keepUnread`). Each format is given its fixture with one field of one entry in a form
 * nobody reads, one after the other.
 */
const importers = testImporters();
afterAll(() => importers.close());

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The longest list of objects in a document, and where it is. */
function listIn(doc: unknown, path: (string | number)[] = []): (string | number)[] | undefined {
  let best: { path: (string | number)[]; length: number } | undefined;
  const walk = (value: unknown, at: (string | number)[], depth: number) => {
    if (Array.isArray(value)) {
      if (value.some(isObject) && (best === undefined || value.length > best.length))
        best = { path: at, length: value.length };
      return;
    }
    if (isObject(value) && depth < 5)
      for (const [key, child] of Object.entries(value)) walk(child, [...at, key], depth + 1);
  };
  walk(doc, path, 0);
  return best?.path;
}

/** The leaves of an entry, each by its path; of a list in it those of the first item, and the list itself. */
function leaves(value: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (path.length > 7) return [path];
  if (isObject(value))
    return Object.entries(value).flatMap(([key, child]) => leaves(child, [...path, key]));
  if (Array.isArray(value) && isObject(value[0])) return [path, ...leaves(value[0], [...path, 0])];
  return [path];
}

const at = (doc: unknown, path: readonly (string | number)[]) =>
  path.reduce<unknown>((value, key) => (value as Json)[key], doc);

/** The document with the value at `path` in another form. */
function changed(doc: unknown, path: readonly (string | number)[]): unknown {
  const copy = structuredClone(doc);
  const parent = at(copy, path.slice(0, -1)) as Json;
  const key = path.at(-1) as string;
  parent[key] = { form: parent[key] };
  return copy;
}

/** The cells of a table's row, and how to write them again. */
function cellsOf(row: string, mark: string): string[] {
  const cells: string[] = [];
  let quoted = false;
  let from = 0;
  for (let i = 0; i <= row.length; i++) {
    if (row[i] === '"') quoted = !quoted;
    if (i === row.length || (row[i] === mark && !quoted)) {
      cells.push(row.slice(from, i));
      from = i + 1;
    }
  }
  return cells;
}

/** An answer as one field after the other has another form, by the fields of its first entries. */
function* otherForms(text: string): Generator<{ entry: number; field: string; body: string }> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    if (text.trimStart().startsWith("<")) yield* otherElements(text);
    else yield* otherCells(text);
    return;
  }
  const list = listIn(doc);
  const entries = list === undefined ? 0 : (at(doc, list) as unknown[]).length;
  for (let entry = 0; entry < Math.min(entries, ENTRIES); entry++) {
    const where = [...(list ?? []), entry];
    if (!isObject(at(doc, where))) continue;
    for (const path of leaves(at(doc, where)))
      yield {
        entry,
        field: path.join("."),
        body: JSON.stringify(changed(doc, [...where, ...path])),
      };
  }
}

/** The first elements of each name, each with its text inside another element. */
function* otherElements(text: string): ReturnType<typeof otherForms> {
  const seen = new Map<string, number>();
  for (const m of text.matchAll(/<([\w:.-]+)([^<>]*)>([^<>]+)<\/\1>/g)) {
    const [whole, tag = "", attributes = "", inner = ""] = m;
    const entry = seen.get(tag) ?? 0;
    if (entry >= ENTRIES || inner.trim() === "") continue;
    seen.set(tag, entry + 1);
    const other = `<${tag}${attributes}><form>${inner}</form></${tag}>`;
    const body = text.slice(0, m.index) + other + text.slice(m.index + whole.length);
    yield { entry, field: tag, body };
  }
}

/** The lines of a table, which of them is its header and what its cells are apart by. */
function tableIn(text: string): { lines: string[]; top: number; mark: string } {
  const lines = text.split("\n");
  // Its header is the first line with the most columns that say something.
  const columns = (line: string, mark: string) =>
    cellsOf(line, mark).filter((cell) => cell.trim() !== "").length;
  let top = 0;
  let mark = ",";
  for (const [i, line] of lines.slice(0, 20).entries())
    for (const candidate of [";", "\t", ","])
      if (columns(line, candidate) > columns(lines[top] ?? "", mark)) [top, mark] = [i, candidate];
  return { lines, top, mark };
}

/** The cells of the first rows, each without anything that can be read. */
function* otherCells(text: string): ReturnType<typeof otherForms> {
  const { lines, top, mark } = tableIn(text);
  const names = cellsOf(lines[top] ?? "", mark);
  for (let entry = 0; entry < ENTRIES && (lines[top + 1 + entry] ?? "") !== ""; entry++) {
    const cells = cellsOf(lines[top + 1 + entry] ?? "", mark);
    for (const [i, field] of names.slice(0, cells.length).entries())
      yield {
        entry,
        field,
        body: lines.with(top + 1 + entry, cells.with(i, "?").join(mark)).join("\n"),
      };
  }
}

/** An answer without one of the first entries of its list. */
function* withoutOne(text: string): Generator<{ entry: number; body: string }> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    if (text.trimStart().startsWith("<")) return;
    const { lines, top } = tableIn(text);
    for (let entry = 0; entry < ENTRIES && (lines[top + 1 + entry] ?? "") !== ""; entry++)
      yield { entry, body: lines.toSpliced(top + 1 + entry, 1).join("\n") };
    return;
  }
  const list = listIn(doc);
  if (list === undefined) return;
  const { length } = at(doc, list) as unknown[];
  for (let entry = 0; entry < Math.min(length, ENTRIES); entry++) {
    const copy = structuredClone(doc);
    (at(copy, list) as unknown[]).splice(entry, 1);
    yield { entry, body: JSON.stringify(copy) };
  }
}

const idsOf = ({ output }: DecodeResult) =>
  new Set([...output.situations, ...output.features].map((draft) => String(draft["id"])));

const judged = Object.entries(SLOT_LEDGER)
  .flatMap(([key, { full, ...entry }]) =>
    full === undefined ? [] : [{ key, entry: { ...entry, full } }],
  )
  .filter(({ key, entry }) => {
    const slot = SLOTS.get(key);
    return (
      slot !== undefined &&
      entry.kind !== "measurements" &&
      slotFacts(slot).completeness.absence !== "kept" &&
      !["cells", "session"].includes(slotFacts(slot).delivery)
    );
  });

/** How many entries of each list are tried. */
const ENTRIES = 2;

/**
 * The formats whose unread entries do not say which record they are of, with why. What may be
 * one of them stays for a limited time. An entry of any other format names its record as long
 * as it has its id.
 */
const NAMELESS: Readonly<Record<string, string>> = {
  "roads/lta": "an incident's id is made of its place and text",
  "roads/gddkia": "an event's id is made of its place and its road",
  "charging/evroam": "a site's id is its place and its name",
  "charging/oicp": "a row is one charge point of a site that is made of several",
  "charging/csv": "the table tried here makes a site's id of its place",
  "roads/trafikverket": "the events tried here have their place in more than one form",
  "weather/eccc-swob": "none of its stations ends by being absent",
  "border/cbp-bwt": "a port that gives its number is always read",
};

/**
 * The formats whose reader refuses the whole answer for one entry that breaks its contract, so
 * the last publication stands for as long as that of a source that fails.
 */
const REFUSING: ReadonlySet<string> = new Set([
  "roads/sevas",
  "roads/caltrans-lcs",
  "parking/taipei",
  "parking/vegvesen-parkreg",
  "charging/geofa",
  "charging/pun",
  "cameras/quebec-cameras",
  "weather/fmi-weather",
  "weather/smhi-metobs",
]);

/** Whether what is stored under an id stands for the sake of the decode's word on its publisher. */
const standsBy = ({ output: { publication } }: DecodeResult, id: string) =>
  publication?.stated !== undefined &&
  (publication.stated.unlicensed.includes(id) ||
    !publication.stated.idPrefixes.some((prefix) => id.startsWith(prefix)));

describe("an entry in a form nobody reads", { timeout: 60_000 }, () => {
  it.each(judged)("$key ends no record", async ({ key, entry: of }) => {
    const { payloads } = of.full;
    const run = await ledgerRun(importers, key, of);
    const before = idsOf(await run.full());
    const lost: string[] = [];
    const seen = { named: 0, unnamed: 0, refused: 0 };
    for (const [role, given] of Object.entries(payloads)) {
      const bodies = [given].flat();
      const [first] = bodies as (string | Buffer)[];
      if (first === undefined) continue;
      for (const { entry, field, body } of otherForms(bodyOf(first).toString("utf8"))) {
        const answer = { ...payloads, [role]: [Buffer.from(body), ...bodies.slice(1)] };
        const result = await run.full(answer).catch(() => undefined);
        if (result === undefined) {
          // The reader refuses the whole answer, and nothing ends by it.
          seen.refused++;
          continue;
        }
        const now = idsOf(result);
        const gone = [...before].filter((id) => !now.has(id) && !standsBy(result, id));
        const { unread } = result.output;
        const unsaid = gone.filter((id) => unread?.ids.includes(id) !== true);
        seen.named += gone.length - unsaid.length;
        if (unsaid.length === 0) continue;
        if ((unread?.unnamed ?? 0) > 0) seen.unnamed += unsaid.length;
        // An entry that gave up its id is read under another one, and counts as such.
        else if (now.size < before.size)
          lost.push(
            `${field} of ${role}[${entry}]: ${unsaid.join()} ${JSON.stringify(result.skipped)}`,
          );
      }
    }
    if (process.env["OC_SWEEP"]) process.stdout.write(`SWEEP ${key} ${JSON.stringify(seen)}\n`);
    expect(lost).toEqual([]);
    expect(seen.named === 0 && seen.unnamed > 0).toBe(Object.hasOwn(NAMELESS, key));
    expect(seen.named + seen.unnamed === 0 && seen.refused > 1).toBe(REFUSING.has(key));
  });
});

/**
 * What left its list has ended, whatever another list of the same poll still says of it. Nothing
 * may pass for an entry that nobody can read only because its counterpart is gone.
 */
describe("an entry that left its list", { timeout: 60_000 }, () => {
  it.each(judged)("$key leaves none behind that nobody can read", async ({ key, entry: of }) => {
    const { payloads } = of.full;
    const run = await ledgerRun(importers, key, of);
    const whole = await run.full();
    const before = idsOf(whole);
    const taken: string[] = [];
    for (const [role, given] of Object.entries(payloads)) {
      const bodies = [given].flat();
      const [first] = bodies as (string | Buffer)[];
      if (first === undefined) continue;
      for (const { entry, body } of withoutOne(bodyOf(first).toString("utf8"))) {
        const answer = { ...payloads, [role]: [Buffer.from(body), ...bodies.slice(1)] };
        const result = await run.full(answer).catch(() => undefined);
        if (result === undefined) continue;
        const now = idsOf(result);
        const { unread } = result.output;
        const gone = [...before].filter((id) => !now.has(id));
        const named = gone.filter((id) => unread?.ids.includes(id));
        const more = (unread?.unnamed ?? 0) - (whole.output.unread?.unnamed ?? 0);
        if (named.length > 0 || more > 0)
          taken.push(`${role}[${entry}]: gone ${gone.join()}; named ${named.join()}; ${more} more`);
      }
    }
    expect(taken).toEqual([]);
  });
});
