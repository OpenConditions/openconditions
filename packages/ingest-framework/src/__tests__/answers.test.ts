import { describe, expect, test } from "vitest";
import { listAt, readAnswer, readList } from "../answers.js";
import { decodeLayout } from "../layouts/decode.js";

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
