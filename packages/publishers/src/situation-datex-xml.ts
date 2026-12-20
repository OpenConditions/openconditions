import type { Effect } from "@openconditions/model";
import type { ProjectionDiagnostics } from "./export-diagnostics.js";

export type DatexRec = Record<string, unknown>;
export type DatexText = { lang: string; text: string }[];

/** A public comment: its text and, where it says what it is, its DATEX `commentType`. */
export interface DatexComment {
  text: DatexText;
  type?: string;
}

/** A table's own entry for a key; an inherited key such as `constructor` is none. */
export function ownEntry<T>(
  table: Readonly<Record<string, T>>,
  key: string | undefined,
): T | undefined {
  return key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}

/** A DATEX enumeration value outside the schema's list. */
export function extended(value: string): DatexRec {
  return { "@__extendedValue": value, "#text": "_extended" };
}

/** Whether two values of the model say the same: a direction, a place, a text. */
export const sameJson = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** snake_case → camelCase, which is how the kernel's informant types derive from DATEX's. */
export const camelCase = (token: string): string =>
  token.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** A DATEX `MultilingualString`: every language of a text. */
export function multilingual(text: DatexText): DatexRec {
  return {
    "com:values": { "com:value": text.map((t) => ({ "@_lang": t.lang, "#text": t.text })) },
  };
}

/** A road's name, plain in `roadInformation`, so only its first language. */
export const roadName = (road: DatexRec): { lang: string; text: string } | undefined =>
  (road["name"] as DatexText | undefined)?.[0];

/** The characters a DATEX `String` or `MultilingualStringValue` holds at most. */
const DATEX_STRING_LENGTH = 1024;

/** Text cut to what a DATEX string holds, counted in characters as XML Schema counts them. */
export function datexString(
  value: string,
  diagnostics: ProjectionDiagnostics | undefined,
  path: string,
  effect?: Effect,
): string {
  const chars = Array.from(value);
  if (chars.length <= DATEX_STRING_LENGTH) return value;
  diagnostics?.emit(
    "field_precision_reduced",
    "field",
    "reduced",
    path,
    `DATEX strings hold at most ${DATEX_STRING_LENGTH} characters; the text is cut there.`,
    effect,
  );
  return chars.slice(0, DATEX_STRING_LENGTH).join("");
}

/** Localised text with each value cut to what a DATEX string holds. */
export const datexText = (
  text: DatexText,
  diagnostics: ProjectionDiagnostics | undefined,
  path: string,
): DatexText =>
  text.map((t, i) => ({ ...t, text: datexString(t.text, diagnostics, `${path}/${i}/text`) }));

export function comment({ text, type }: DatexComment): DatexRec {
  return {
    "sit:comment": multilingual(text),
    ...(type !== undefined ? { "sit:commentType": type } : {}),
  };
}
