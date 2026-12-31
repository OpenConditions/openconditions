import type { AuxiliaryReader } from "@openconditions/ingest-framework/importer";
import type { OsmWay } from "@openconditions/road-network";
import { parseMaxspeedKph } from "./maxspeed.js";
import { parseOnewayTag } from "./oneway.js";

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN = new Set([0x5b, 0x7b]);
const CLOSE = new Set([0x5d, 0x7d]);
const BRACE = 0x7b;
const BRACKET = 0x5b;

/**
 * Takes an Overpass JSON answer apart as it arrives: `write` gives the
 * elements each chunk completes, so a country's roads are never held whole.
 * What is left of the document without them, a `0` in the place of each, is
 * parsed at the end, which tells a broken or cut answer from a whole one.
 */
class OverpassElements {
  #depth = 0;
  #inString = false;
  #escaped = false;
  /** Whether the array being read is the document's `elements`. */
  #listed = false;
  /** The element being read, up to the current chunk. */
  #element: Buffer[] | undefined;
  #rest: string[] = [];

  write(chunk: Buffer): unknown[] {
    const found: unknown[] = [];
    let from = 0;
    for (let at = 0; at < chunk.length; at++) {
      const byte = chunk[at] as number;
      if (this.#inString) {
        if (this.#escaped) this.#escaped = false;
        else if (byte === BACKSLASH) this.#escaped = true;
        else if (byte === QUOTE) this.#inString = false;
        continue;
      }
      if (byte === QUOTE) this.#inString = true;
      else if (OPEN.has(byte)) {
        if (byte === BRACKET && this.#depth === 1) {
          this.#keep(chunk.subarray(from, at));
          from = at;
          this.#listed = /"elements"\s*:\s*$/.test(this.#tail());
        }
        if (byte === BRACE && this.#depth === 2 && this.#listed) {
          this.#keep(chunk.subarray(from, at));
          from = at;
          this.#element = [];
        }
        this.#depth++;
      } else if (CLOSE.has(byte)) {
        this.#depth--;
        if (this.#depth === 2 && this.#element !== undefined) {
          this.#element.push(chunk.subarray(from, at + 1));
          found.push(parse(Buffer.concat(this.#element)));
          this.#element = undefined;
          this.#rest.push("0");
          from = at + 1;
        } else if (this.#depth === 1) this.#listed = false;
      }
    }
    // The chunk is a view the next read may overwrite.
    if (this.#element !== undefined) this.#element.push(Buffer.from(chunk.subarray(from)));
    else this.#keep(chunk.subarray(from));
    return found;
  }

  /** Throws on an answer that is not whole, or that Overpass itself gave up on. */
  close(): void {
    const root = (parse(Buffer.from(this.#rest.join(""), "latin1")) ?? {}) as {
      remark?: unknown;
      elements?: unknown;
    };
    if (typeof root.remark === "string" && root.remark.startsWith("runtime error")) {
      throw new Error(`overpass: ${root.remark}`);
    }
    if (!Array.isArray(root.elements)) throw new Error("overpass: body has no elements array");
  }

  #keep(bytes: Buffer): void {
    if (bytes.length > 0) this.#rest.push(bytes.toString("latin1"));
  }

  /** The end of what was kept: enough to hold the key before an array. */
  #tail(): string {
    return this.#rest.slice(-64).join("").slice(-256);
  }
}

function parse(text: Buffer): unknown {
  try {
    return JSON.parse(text.toString("utf8"));
  } catch {
    throw new Error("overpass: body is not valid JSON");
  }
}

interface OverpassElement {
  type?: unknown;
  id?: unknown;
  tags?: Record<string, unknown> | null;
  // Overpass emits `null` for a node it cannot resolve, which large queries meet.
  geometry?: ({ lat?: unknown; lon?: unknown } | null)[];
}

/** An element of an `out geom` answer as a road; undefined for any other, and for one without a line. */
function wayOf(element: OverpassElement): OsmWay | undefined {
  const { type, id, geometry } = element;
  if (type !== "way" || !Number.isSafeInteger(id) || !Array.isArray(geometry)) return undefined;
  const coords: [number, number][] = [];
  for (const node of geometry) {
    if (Number.isFinite(node?.lon) && Number.isFinite(node?.lat)) {
      coords.push([node?.lon as number, node?.lat as number]);
    }
  }
  if (coords.length < 2) return undefined;
  const tags = element.tags ?? {};
  const text = (name: string) => {
    const value = tags[name];
    return typeof value === "string" ? value : undefined;
  };
  const ref = text("ref");
  const name = text("name");
  const maxspeedKph = parseMaxspeedKph(text("maxspeed") ?? "");
  return {
    wayId: id as number,
    coords,
    highway: text("highway") ?? "",
    ...parseOnewayTag(text("oneway")),
    ...(ref ? { ref } : {}),
    ...(name ? { name } : {}),
    ...(maxspeedKph !== null ? { maxspeedKph } : {}),
  };
}

/** Reads the ways of an Overpass `out geom` answer. */
export function overpassWays(): AuxiliaryReader {
  const elements = new OverpassElements();
  return {
    write: (chunk) =>
      elements.write(chunk).flatMap((element) => wayOf(element as OverpassElement) ?? []),
    close: () => {
      elements.close();
      return [];
    },
  };
}

/** Reads the speed limit of the first way of an Overpass `out tags` answer, when it states one in numbers. */
export function overpassMaxspeed(): AuxiliaryReader {
  const elements = new OverpassElements();
  let first: OverpassElement | undefined;
  return {
    write: (chunk) => {
      const [element] = elements.write(chunk) as OverpassElement[];
      first ??= element;
      return [];
    },
    close: () => {
      elements.close();
      const raw = first?.tags?.["maxspeed"];
      const kph = typeof raw === "string" ? parseMaxspeedKph(raw) : null;
      return kph === null ? [] : [{ kph }];
    },
  };
}
