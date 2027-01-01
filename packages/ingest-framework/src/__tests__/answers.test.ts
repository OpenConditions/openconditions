import { describe, expect, test } from "vitest";
import { accountFor, listAt, readAnswer, readList, setAside } from "../answers.js";
import { defineImporter } from "../define-importer.js";
import { decodeLayout } from "../layouts/decode.js";
import { emptyParseOutput, type FeedPayloads, type ParseContext } from "../parse-output.js";
import type { ReaderFeed } from "../reader-feed.js";

const SIGN_IN = Buffer.from("<!doctype html><html><body>Please sign in</body></html>");
const body = (doc: unknown) => Buffer.from(JSON.stringify(doc));

describe("readList", () => {
  test("reads the answer itself or the list at a path, an empty one included", () => {
    expect(readList(body([1, 2]), "the list")).toEqual([1, 2]);
    expect(readList(body({ data: { items: [3] } }), "the list", "data.items")).toEqual([3]);
    expect(readList(body({ items: [] }), "the list", "items")).toEqual([]);
    expect(readList(Buffer.from('\uFEFF{"items":[1]}'), "the list", "items")).toEqual([1]);
  });

  test.each([
    ["a sign-in page", SIGN_IN],
    ["an empty body", Buffer.alloc(0)],
    ["a cut body", body({ items: [{ id: 1 }, { id: 2 }] }).subarray(0, 20)],
    ["an error object", body({ error: "down" })],
    ["a null document", body(null)],
    ["a list that is none", body({ items: "none" })],
  ])("refuses %s", (_, bytes) => {
    expect(() => readList(bytes, "the closure list", "items")).toThrow(/the closure list/);
  });
});

test("readAnswer takes what its format must hold, and refuses an answer without it", () => {
  const both = (doc: unknown) => {
    const { a, b } = (doc ?? {}) as { a?: number; b?: number };
    return a !== undefined && b !== undefined ? { a, b } : undefined;
  };
  expect(readAnswer(body({ a: 1, b: 2 }), "the pair", both)).toEqual({ a: 1, b: 2 });
  expect(() => readAnswer(body({ a: 1 }), "the pair", both)).toThrow("the pair");
});

test("listAt refuses what is no list, by name", () => {
  expect(listAt({ a: { b: [] } }, "the answer", "a.b")).toEqual([]);
  expect(() => listAt({ a: 1 }, "the answer", "a.b")).toThrow("the answer holds no list at a.b");
  expect(() => listAt({}, "the answer")).toThrow("the answer is no list");
});

describe("an importer's answers", () => {
  const feed = { id: "xx-a-events" } as ReaderFeed;
  const ctx: ParseContext = { fetchedAt: "2026-09-18T10:00:00Z", reference: {} };
  /** A reader that swallows what it cannot read, as one written in a hurry does. */
  const careless = (bytes: Buffer): unknown[] => {
    try {
      return readList(bytes, "the list", "items");
    } catch {
      return [];
    }
  };
  const read = (payloads: FeedPayloads, each: (bytes: Buffer) => unknown[] = careless) => {
    const importer = defineImporter({
      family: "roads/x",
      slots: {
        "roads/x": {
          full: (_feed, { main = [], details = [] }) => ({
            ...emptyParseOutput(),
            situations: [...main, ...details].flatMap(each) as Record<string, unknown>[],
          }),
        },
      },
    });
    return importer.slots["roads/x"]!.full!(feed, payloads, ctx).situations;
  };
  const good = body({ items: [{ id: "a" }] });

  test("a list of nothing is an answer", () => {
    expect(read({ main: [body({ items: [] })] })).toEqual([]);
    expect(read({ main: [good, body({ items: [] })] })).toEqual([{ id: "a" }]);
  });

  test.each([
    ["a sign-in page", SIGN_IN],
    ["an empty body", Buffer.alloc(0)],
    ["a cut body", good.subarray(0, 15)],
    ["an error object", body({ error: "down" })],
  ])("%s the reader made nothing of fails the decode, alone or among others", (_, bytes) => {
    expect(() => read({ main: [bytes] })).toThrow(/roads\/x: .*answer 1 of 1 to main/);
    expect(() => read({ main: [good, bytes, good] })).toThrow(/answer 2 of 3 to main/);
    expect(() => read({ main: [good], details: [bytes] })).toThrow(/answer 1 of 1 to details/);
  });

  test("a body read in an earlier decode counts for nothing in the next", () => {
    expect(read({ main: [good] })).toHaveLength(1);
    expect(() => read({ main: [good] }, () => [])).toThrow(/answer 1 of 1/);
  });

  test("a reader of another encoding says itself that it found the list", () => {
    const lines = (bytes: Buffer) => {
      const [head, ...rest] = bytes.toString().split("\n");
      if (head === "id") accountFor(bytes);
      return rest.filter(Boolean).map((id) => ({ id }));
    };
    expect(read({ main: [Buffer.from("id\n7\n")] }, lines)).toEqual([{ id: "7" }]);
    expect(read({ main: [Buffer.from("id\n")] }, lines)).toEqual([]);
    expect(() => read({ main: [SIGN_IN] }, lines)).toThrow(/answer 1 of 1/);
  });

  test("a detail left out on purpose is counted, and ends nothing", () => {
    const importer = defineImporter({
      family: "roads/x",
      slots: {
        "roads/x": {
          full: (own, { details = [] }) => {
            for (const bytes of details) setAside(own.id, bytes);
            return emptyParseOutput();
          },
        },
      },
    });
    importer.slots["roads/x"]!.full!(feed, { details: [SIGN_IN] }, ctx);
    expect(importer.drainSkips(feed.id)).toEqual({ malformed: 1 });
  });

  test("live states and cells are held to the same", () => {
    const importer = defineImporter({
      family: "roads/x",
      slots: {
        "roads/x": {
          cell: () => emptyParseOutput(),
          status: () => ({ observations: [], rejected: 0 }),
        },
      },
    });
    const { cell, status } = importer.slots["roads/x"]!;
    const at = { id: "1/0/0", west: 0, south: 0, east: 1, north: 1 };
    expect(() => cell!(feed, { main: [SIGN_IN] }, { ...ctx, cell: at })).toThrow(/to main/);
    expect(() => status!(feed, { status: [SIGN_IN] }, ctx, new Map())).toThrow(/to status/);
  });
});

describe("the generic layouts", () => {
  const block = { lon: "x", lat: "y" };
  const unreadable: [string, Buffer][] = [
    ["a sign-in page", SIGN_IN],
    ["an empty body", Buffer.alloc(0)],
    ["a plain message", Buffer.from("Service unavailable, try again later")],
  ];

  test.each(unreadable)("no layout reads %s", (_, bytes) => {
    for (const kind of ["geojson", "json", "csv"] as const)
      expect(() => decodeLayout(kind, bytes, block), kind).toThrow();
  });

  test("an object without the list is no empty list", () => {
    expect(() => decodeLayout("geojson", body({ error: "down" }), block)).toThrow(/features/);
    expect(() => decodeLayout("json", body({ error: "down" }), block)).toThrow(/no list/);
    expect(() => decodeLayout("json", body({ rows: 1 }), { ...block, records: "rows" })).toThrow(
      /no list at rows/,
    );
  });

  test("a list of nothing is read as such", () => {
    expect(decodeLayout("geojson", body({ features: [] }), block)).toEqual([]);
    expect(decodeLayout("json", body([]), block)).toEqual([]);
    expect(decodeLayout("csv", Buffer.from("id,x,y\n"), block)).toEqual([]);
  });

  test("a table names the columns its block places a record by", () => {
    expect(() => decodeLayout("csv", Buffer.from("\n"), {})).toThrow("no header");
    expect(() => decodeLayout("csv", Buffer.from("id,x\n1,8\n"), block)).toThrow(/no column y/);
    const point = { point: { field: "pos", order: "latlon" } } as const;
    expect(() => decodeLayout("csv", Buffer.from("id,x,y\n1,8,47\n"), point)).toThrow(
      /no column pos/,
    );
  });

  test("a table cut inside a row is no table", () => {
    const whole = 'id,x,y,note\n1,8,47,"a, b"\n2,8,47,c\n';
    expect(decodeLayout("csv", Buffer.from(whole), block)).toHaveLength(2);
    // Without its last line break the file is as whole as with it.
    expect(decodeLayout("csv", Buffer.from(whole.trimEnd()), block)).toHaveLength(2);
    expect(() => decodeLayout("csv", Buffer.from(whole.slice(0, -6)), block)).toThrow(/cut/);
    expect(() => decodeLayout("csv", Buffer.from(whole.slice(0, 21)), block)).toThrow(/cut/);
    // A short row before the last is the publisher's own.
    const short = "id,x,y,note\n1,8,47\n2,8,47,c\n";
    expect(decodeLayout("csv", Buffer.from(short), block)).toHaveLength(2);
  });
});
