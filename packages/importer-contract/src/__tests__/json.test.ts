import { describe, expect, it } from "vitest";
import { decodeJson, encodeJson } from "../index.js";

const roundTrip = (value: unknown) => decodeJson(encodeJson(value));

describe("JSON on the wire", () => {
  it("writes an integer beyond 2^53 as its decimal string", () => {
    expect(roundTrip({ id: 2 ** 53, safe: 2 ** 53 - 1, far: [1e21] })).toEqual({
      id: "9007199254740992",
      safe: 2 ** 53 - 1,
      far: ["1000000000000000000000"],
    });
  });

  it("keeps digits that only look like a large number", () => {
    const value = { text: ":12345678901234567890,", lon: 5.123456789012345, small: 1.5e-9 };
    expect(roundTrip(value)).toEqual(value);
  });

  it("writes a number that is not finite as null, for the host to reject its record alone", () => {
    expect(roundTrip([{ value: Number.NaN }, { value: 1 }])).toEqual([
      { value: null },
      { value: 1 },
    ]);
  });

  it("tells a missing member from a null one", () => {
    expect(roundTrip({ gone: undefined, empty: null })).toEqual({ empty: null });
  });

  it("accepts one name in several objects", () => {
    const text = '{"a":{"b":1.0},"c":[{"b":2},{"b":"}{\\"b\\":"}],"b":3}';
    expect(decodeJson(Buffer.from(text))).toEqual({
      a: { b: 1 },
      c: [{ b: 2 }, { b: '}{"b":' }],
      b: 3,
    });
  });

  it("finds a repeated name at any depth", () => {
    const text = '{"a":[{"b":{"c":1,"d":[],"c":2}}]}';
    expect(() => decodeJson(Buffer.from(text))).toThrow('"c" is named twice');
  });

  it("writes text cut in the middle of a character with the mark for it, names too", () => {
    const cut = "ok 😀".slice(0, 4);
    expect(roundTrip({ text: cut, [cut]: [2 ** 53] })).toEqual({
      text: "ok \ufffd",
      "ok \ufffd": ["9007199254740992"],
    });
  });
});
