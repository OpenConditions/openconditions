import { readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DecodedRecords, RecordDraft } from "@openconditions/ingest-framework";
import { isValidityInEffectAt, type Validity } from "@openconditions/model";
import { expect } from "vitest";

/**
 * What a few records of each slot's fixture have to say, read off the
 * publisher's payload by a person and never off the output. The counts beside
 * them in the ledger show that a slot was decoded; these show that it was
 * understood. One file per domain, `<domain>.ts`, exports its `facts`.
 */

/** One record: by the end of its id, which is the publisher's own, or by what tells it from the rest. */
export type RecordOf = string | ((draft: RecordDraft) => boolean);

/**
 * What the payload says of a record. `closed`, `inEffectAt` and
 * `notInEffectAt` are read out of a situation as a router reads it. Any other
 * key is a path into the draft (`location.roads.0.ref`) with the value there:
 * a regular expression for a text, `null` for a member that has to be absent,
 * anything else as it is, an object or a list by the members it names.
 */
export interface Expected {
  /** Whether the record closes its road, or the slip road it is on, to every vehicle. */
  closed?: boolean;
  /** Instants at which the payload has it in effect, and at which it has not. */
  inEffectAt?: readonly string[];
  notInEffectAt?: readonly string[];
  readonly [path: string]: unknown;
}

export interface RecordFact {
  record: RecordOf;
  expect: Expected;
}

/** Facts by slot: `roads/gddkia`. */
export type SlotFacts = Readonly<Record<string, readonly RecordFact[]>>;

const CLASSES = ["situations", "features", "observations", "offers"] as const;

/** The one record a fact is about; a fact that fits several is no fact of any. */
function recordOf(key: string, output: DecodedRecords, record: RecordOf): RecordDraft {
  const drafts = CLASSES.flatMap((cls) => output[cls]);
  const fits =
    typeof record === "string"
      ? (d: RecordDraft) => String(d["id"]).endsWith(`:${record}`)
      : record;
  const found = drafts.filter(fits);
  expect(
    found.map(({ id }) => id),
    `${key}: the record ${String(record)}`,
  ).toHaveLength(1);
  return found[0] as RecordDraft;
}

const at = (draft: RecordDraft, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], draft);

/** Whether a record closes what it lies on: a closure for every vehicle, whoever may still pass. */
const closes = (draft: RecordDraft): boolean =>
  ((draft["effects"] ?? []) as { kind: string; applicability?: { kind: string } }[]).some(
    ({ kind, applicability }) => kind === "closure" && applicability?.kind === "all",
  );

/** Holds one slot's output against its facts. */
export function checkFacts(key: string, facts: SlotFacts[string], output: DecodedRecords): void {
  for (const { record, expect: expected } of facts) {
    const draft = recordOf(key, output, record);
    const { closed, inEffectAt = [], notInEffectAt = [], ...members } = expected;
    const about = `${key} ${String(draft["id"])}`;
    if (closed !== undefined) expect(closes(draft), `${about} closed`).toBe(closed);
    const inEffect = (instant: string) =>
      isValidityInEffectAt(draft["validity"] as Validity, new Date(instant));
    for (const instant of inEffectAt)
      expect(inEffect(instant), `${about} at ${instant}`).toBe(true);
    for (const instant of notInEffectAt)
      expect(inEffect(instant), `${about} at ${instant}`).toBe(false);
    for (const [path, value] of Object.entries(members)) {
      const actual = at(draft, path);
      const where = `${about} ${path}`;
      if (value === null) expect(actual, where).toBeUndefined();
      else if (value instanceof RegExp) expect(actual, where).toMatch(value);
      else if (typeof value === "object") expect(actual, where).toMatchObject(value as object);
      else expect(actual, where).toEqual(value);
    }
  }
}

/** The facts of every domain that has a file here, by domain. */
export async function domainFacts(): Promise<ReadonlyMap<string, SlotFacts>> {
  const files = readdirSync(import.meta.dirname).filter(
    (file) => file.endsWith(".ts") && file !== "index.ts",
  );
  const read = files.map(async (file) => {
    const { facts } = (await import(pathToFileURL(join(import.meta.dirname, file)).href)) as {
      facts: SlotFacts;
    };
    return [file.replace(/\.ts$/, ""), facts] as const;
  });
  return new Map(await Promise.all(read));
}
