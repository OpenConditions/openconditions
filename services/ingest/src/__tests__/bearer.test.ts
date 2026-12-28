import { expect, it } from "vitest";
import { bearerOf } from "../api/bearer.js";

it.each([
  ["Bearer abc", "abc"],
  ["  bearer \t abc  ", "abc"],
  ["Bearer a b", "a b"],
  ["Bearer", ""],
  ["Bearer  ", ""],
  ["Bearerabc", undefined],
  ["Basic abc", undefined],
  ["", undefined],
  [undefined, undefined],
])("reads the token of %j as %j", (header, token) => {
  expect(bearerOf(header)).toBe(token);
});
