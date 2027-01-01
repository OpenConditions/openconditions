import { childMessage, hostMessage } from "@openconditions/importer-contract";
import { INSTANT_SAMPLES } from "./importer-instants.js";
import { CHILD_MESSAGES, HOST_MESSAGES } from "./importer-vectors.js";

/**
 * Valid messages and every small change to one, with whether the contract still
 * takes it. An implementation in another language has to agree on each.
 */

type Path = readonly (string | number)[];
interface Change {
  /** The message it is made to, by its place. */
  of: number;
  at: Path;
  /** The value put there; with neither this nor `fill`, the member is taken out. */
  to?: unknown;
  /** A text of so many `x` put there, which would be long to write. */
  fill?: number;
  valid: boolean;
}

/** Put in place of every value: one of each type, and the edges between them. */
const ANYWHERE: readonly unknown[] = [null, true, false, 0, 1, -1, 0.5, "", "x", [], {}, [1], [{}]];
/** The lengths a text of the contract may be bounded by, and one more. */
const LENGTHS = [64, 65, 128, 129, 256, 257, 1024, 1025, 4096, 4097];
/** Put in place of every text, each close to something the contract describes by a pattern. */
const TEXTS: readonly string[] = [
  // A length counts code points: neither UTF-16 units nor bytes.
  "é".repeat(64),
  "😀".repeat(33),
  "😀".repeat(65),
  "a".repeat(64),
  "A".repeat(64),
  "g".repeat(64),
  "roads/datex2",
  "roads/",
  "/datex2",
  "roads/-x",
  "roads/x/y",
  "Roads/x",
  "1/x",
  ...INSTANT_SAMPLES,
];
const NUMBERS: readonly number[] = [2, 99, 100, 599, 600, 9007199254740991, -9007199254740991];

function* places(value: unknown, at: Path = []): Generator<{ at: Path; value: unknown }> {
  yield { at, value };
  if (typeof value !== "object" || value === null) return;
  for (const [key, member] of Object.entries(value)) {
    yield* places(member, [...at, Array.isArray(value) ? Number(key) : key]);
  }
}

/** `value` with the one at `at` replaced, or taken out where there is nothing to put there. */
function changed(value: unknown, at: Path, to: unknown): unknown {
  const [step, ...rest] = at;
  if (step === undefined) return to;
  if (Array.isArray(value)) {
    return value.map((item, i) => (i === step ? changed(item, rest, to) : item));
  }
  const { [step]: held, ...others } = value as Record<string, unknown>;
  if (rest.length === 0 && to === undefined) return others;
  return { ...others, [step]: changed(held, rest, to) };
}

const accepts = (from: "host" | "child", message: unknown): boolean => {
  try {
    (from === "host" ? hostMessage : childMessage)(message);
    return true;
  } catch {
    return false;
  }
};

export function messageCorpus(): { messages: object[]; changes: Change[] } {
  const messages = [
    ...HOST_MESSAGES.map((message) => ({ from: "host" as const, message })),
    ...CHILD_MESSAGES.map((message) => ({ from: "child" as const, message })),
  ].map(({ from, message }) => ({
    from,
    // As it is read: without the members that are undefined.
    message: JSON.parse(JSON.stringify(message)) as unknown,
  }));
  /** The places already changed, whichever message or item of a list they were in. */
  const seen = new Set<string>();
  const changes = messages.flatMap(({ from, message }, of) => {
    if (!accepts(from, message)) throw new Error(`message ${of} of the corpus is not valid`);
    const { type, operation = "" } = message as { type: string; operation?: string };
    return [...places(message)].flatMap(({ at, value }): Change[] => {
      const place = at.map((step) => (typeof step === "number" ? "*" : step)).join(".");
      const key = `${from} ${type} ${operation} ${place} ${typeof value}`;
      if (seen.has(key)) return [];
      seen.add(key);
      const change = (path: Path, put: Pick<Change, "to" | "fill">): Change => {
        const to = put.fill === undefined ? put.to : "x".repeat(put.fill);
        return { of, at: path, ...put, valid: accepts(from, changed(message, path, to)) };
      };
      const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
      const put = [
        ...(at.length > 0 ? ANYWHERE : []),
        ...(typeof value === "string" ? TEXTS : []),
        ...(typeof value === "number" ? NUMBERS : []),
      ].filter((to) => JSON.stringify(to) !== JSON.stringify(value));
      return [
        ...put.map((to) => change(at, { to })),
        ...(typeof value === "string" ? LENGTHS.map((fill) => change(at, { fill })) : []),
        ...(typeof at.at(-1) === "string" ? [change(at, {})] : []),
        ...(isObject ? [change([...at, "extra"], { to: 1 })] : []),
      ];
    });
  });
  return { messages, changes };
}
