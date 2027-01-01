import { MAX_JSON_DEPTH, ProtocolError, WEIGHT } from "./protocol.js";

/** An integer of 16 digits or more, or one in exponent form: perhaps beyond 2^53. */
const LARGE_NUMBER = /[[:,]-?(?:\d{16,}|\d(?:\.\d+)?e\+\d+)[\],}]/;

/** Half of a surrogate pair, which is written as an escape since UTF-8 has no form for it. */
const LONE_SURROGATE = /\\ud[89a-f]/;

const unsafe = (value: number) =>
  !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));

/**
 * What a JSON payload counts for ({@link WEIGHT}), but for its member names:
 * read from its bytes, so that it is known before anything is made of them.
 */
export function weigh(payload: Uint8Array): number {
  let containers = 0;
  let separators = 0;
  for (let i = 0; i < payload.length; i++) {
    const byte = payload[i];
    if (byte === 0x2c || byte === 0x3a) separators++;
    else if (byte === 0x7b || byte === 0x5b) containers++;
  }
  return payload.length + containers * WEIGHT.container + separators * WEIGHT.separator;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A value as UTF-8 JSON. An integer beyond 2^53 is written as its decimal
 * string. A number that is not finite becomes null, which no numeric field
 * accepts: the host's validation then rejects the record that holds it, not
 * its whole batch. Half a surrogate pair, as text cut between two units ends
 * with, becomes U+FFFD.
 */
export function encodeJson(value: unknown): Buffer {
  return Buffer.from(jsonText(value), "utf8");
}

/** As {@link encodeJson}, before the encoding. */
export function jsonText(value: unknown): string {
  const text = JSON.stringify(value);
  if (!LARGE_NUMBER.test(text) && !LONE_SURROGATE.test(text)) return text;
  return JSON.stringify(value, (_key, held: unknown) => {
    if (typeof held === "string") return held.toWellFormed();
    if (typeof held === "number") {
      return Number.isFinite(held) && unsafe(held) ? String(BigInt(held)) : held;
    }
    if (typeof held !== "object" || held === null || Array.isArray(held)) return held;
    if (Object.keys(held).every((name) => name.isWellFormed())) return held;
    return Object.fromEntries(
      Object.entries(held).map(([name, member]) => [name.toWellFormed(), member]),
    );
  });
}

/**
 * The value of a UTF-8 JSON payload. Refuses invalid UTF-8, a member named
 * twice, an integer beyond 2^53, which would silently lose digits, text no
 * UTF-8 can carry, and values nested deeper than {@link MAX_JSON_DEPTH}.
 * Records each member name in `names`.
 */
export function decodeJson(payload: Uint8Array, names?: Set<string>): unknown {
  let text: string;
  try {
    text = utf8.decode(payload);
  } catch {
    throw new ProtocolError("invalid_utf8", "the payload is not UTF-8");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProtocolError("invalid_json", "the payload is not JSON");
  }
  // Text that reads back as itself names no member twice, since parsing keeps
  // only one of them. Anything else, such as a writer's own number format, is
  // read member by member.
  const suspect = inspect(value, 0, text.includes("\\u"), names);
  if (suspect || JSON.stringify(value) !== text) scan(text);
  return value;
}

/**
 * Whether a parsed value has a number its text may have written with other
 * digits. Refuses one that nests too deep or, where the text has `escapes`, has
 * half a surrogate pair.
 */
function inspect(
  value: unknown,
  depth: number,
  escapes: boolean,
  names: Set<string> | undefined,
): boolean {
  if (depth > MAX_JSON_DEPTH) {
    throw new ProtocolError("invalid_json", "the payload nests too deep");
  }
  const carried = (text: string) => {
    if (escapes && !text.isWellFormed()) {
      throw new ProtocolError("invalid_json", "the payload holds half a surrogate pair");
    }
  };
  if (typeof value === "string") carried(value);
  if (typeof value === "number") return unsafe(value);
  if (typeof value !== "object" || value === null) return false;
  let suspect = false;
  if (Array.isArray(value)) {
    for (const item of value) suspect = inspect(item, depth + 1, escapes, names) || suspect;
    return suspect;
  }
  for (const name in value) {
    carried(name);
    names?.add(name);
    const member = (value as Record<string, unknown>)[name];
    suspect = inspect(member, depth + 1, escapes, names) || suspect;
  }
  return suspect;
}

/** Reads valid JSON text for what parsing does not report. */
function scan(text: string): void {
  /** The member names seen in each open object; undefined for an array. */
  const open: (Set<string> | undefined)[] = [];
  let keyNext = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x22) {
      const start = i;
      for (i++; text.charCodeAt(i) !== 0x22; i++) if (text.charCodeAt(i) === 0x5c) i++;
      if (!keyNext) continue;
      const names = open.at(-1);
      const name = JSON.parse(text.slice(start, i + 1)) as string;
      if (names?.has(name)) {
        throw new ProtocolError("duplicate_key", `${JSON.stringify(name)} is named twice`);
      }
      names?.add(name);
      keyNext = false;
    } else if (ch === 0x7b) {
      open.push(new Set());
      keyNext = true;
    } else if (ch === 0x5b) {
      open.push(undefined);
      keyNext = false;
    } else if (ch === 0x7d || ch === 0x5d) {
      open.pop();
      keyNext = false;
    } else if (ch === 0x2c) {
      keyNext = open.at(-1) !== undefined;
    } else if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      const start = i;
      while (/[-+.\deE]/.test(text[i + 1] ?? "")) i++;
      const literal = text.slice(start, i + 1);
      if (unsafe(Number(literal))) {
        throw new ProtocolError("unsafe_number", `${literal} is beyond the safe integers`);
      }
    }
  }
}
