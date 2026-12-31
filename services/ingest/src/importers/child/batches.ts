import { jsonText, type RecordClass } from "@openconditions/importer-contract";

type Rec = Record<string, unknown>;

/** The text a batch grows to before it is sent; a record is never split. */
const BATCH_CHARS = 512 * 1024;

/** Members every record of a class has alike, worth sharing beside a shared object. */
const COMMON = ["class", "kind", "temporality"];

/**
 * The members two consecutive records share: the objects a reader gave both
 * (the place of every channel of one station), with the common members where
 * they are equal. Undefined when they share no object.
 */
function sharedMembers(a: Rec, b: Rec): Rec | undefined {
  let shared: Rec | undefined;
  for (const [name, value] of Object.entries(a)) {
    if (typeof value === "object" && value !== null && value === b[name]) {
      shared ??= {};
      shared[name] = value;
    }
  }
  if (shared === undefined) return undefined;
  for (const name of COMMON)
    if (a[name] !== undefined && a[name] === b[name]) shared[name] = a[name];
  return shared;
}

const hasAll = (record: Rec, shared: Rec): boolean => {
  for (const name in shared) if (record[name] !== shared[name]) return false;
  return true;
};

const without = (record: Rec, shared: Rec): Rec => {
  const own: Rec = {};
  for (const name in record) if (!(name in shared)) own[name] = record[name];
  return own;
};

/**
 * One class of a decode as the JSON texts of its batches' groups. The records
 * are let go as they are written, so they never stand beside their own text.
 */
export function* batches(records: Rec[]): Generator<string> {
  let groups: string[] = [];
  let items: string[] = [];
  let shared: Rec | undefined;
  let chars = 0;
  const closeGroup = () => {
    if (items.length === 0) return;
    const head = shared === undefined ? "" : `"shared":${jsonText(shared)},`;
    groups.push(`{${head}"items":[${items.join(",")}]}`);
    chars += head.length;
    items = [];
  };
  for (let i = 0; i < records.length; i++) {
    const record = records[i] as Rec;
    const next = records[i + 1];
    if (shared === undefined || !hasAll(record, shared)) {
      const starts = next === undefined ? undefined : sharedMembers(record, next);
      if (shared !== undefined || starts !== undefined) closeGroup();
      shared = starts;
    }
    const item = jsonText(shared === undefined ? record : without(record, shared));
    items.push(item);
    chars += item.length;
    records[i] = undefined as never;
    if (chars >= BATCH_CHARS) {
      closeGroup();
      yield groups.join(",");
      groups = [];
      chars = 0;
    }
  }
  closeGroup();
  if (groups.length > 0) yield groups.join(",");
}

/** A `records` message around the groups {@link batches} wrote. */
export const recordsText = (
  invocation: string,
  seq: number,
  cls: RecordClass,
  groups: string,
): string =>
  `{"type":"records","invocation":${JSON.stringify(invocation)},"seq":${seq},"class":"${cls}","groups":[${groups}]}`;
