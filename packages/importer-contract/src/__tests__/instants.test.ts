import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { instantMs } from "../index.js";

const vectors = JSON.parse(
  readFileSync(new URL("../../vectors/instants.json", import.meta.url), "utf8"),
) as { text: string; at: string | null }[];

it("reads the instants publishers write by one grammar, and no other text", () => {
  // Written out, since the vectors themselves are made by the function.
  const written: Record<string, string | null> = {
    "2026-12-31T10:00:00+0130": "2026-12-31T08:30:00.000Z",
    "2026-12-31T10:00:00.1239Z": "2026-12-31T10:00:00.123Z",
    "2026-12-31T10:00:00.0090000000000000000Z": "2026-12-31T10:00:00.009Z",
    "2026-12-31T10:00.50Z": null,
    "2026-12-31T24:00:00Z": "2027-01-01T00:00:00.000Z",
    "2026-12-31T24:00:00.0001Z": null,
    "2026-02-29T10:00:00Z": null,
    "2024-02-29T10:00:00Z": "2024-02-29T10:00:00.000Z",
    "0099-06-01T00:00:00Z": "0099-06-01T00:00:00.000Z",
    "9999-12-31T24:00:00Z": null,
  };
  expect(vectors.length).toBeGreaterThan(400);
  const given = Object.fromEntries(vectors.map(({ text, at }) => [text, at]));
  expect(given).toMatchObject(written);
  for (const { text, at } of vectors) {
    const ms = instantMs(text);
    expect(ms === undefined ? null : new Date(ms).toISOString(), text).toBe(at);
  }
});

it("agrees with the language wherever that is exact", () => {
  for (const { text, at } of vectors) {
    if (at === null || /T24|\.\d{10,}/.test(text)) continue;
    expect(Date.parse(text.toUpperCase()), text).toBe(Date.parse(at));
  }
});
