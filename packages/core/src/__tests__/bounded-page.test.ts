import { describe, expect, it } from "vitest";
import { boundedPage, MOST_EXAMINED } from "../bounded-page.js";

const keys = (n: number) => Array.from({ length: n }, (_, i) => i);

/** Reads `rows` to the end, a page of `limit` at a time; what each request looked at and gave. */
async function readAll(
  rows: number[],
  matching: (row: number) => boolean,
  limit: number,
  lookup?: (after: number) => number[] | undefined,
) {
  const requests: { examined: number; given: number }[] = [];
  const found: number[] = [];
  let cursor = -1;
  for (;;) {
    const left = rows.filter((row) => row > cursor);
    let examined = 0;
    const page = await boundedPage<number>(limit, {
      matches: async (most) => {
        const given: number[] = [];
        for (const row of left.slice(0, most)) {
          examined++;
          if (matching(row) && given.push(row) > limit) break;
        }
        return given;
      },
      lastOf: async (most) => left[most - 1]?.toString(),
      ...(lookup ? { lookup: async () => lookup(cursor)?.slice(0, limit + 1) } : {}),
      keyOf: String,
    });
    found.push(...page.rows);
    requests.push({ examined, given: page.rows.length });
    if (page.next === null) return { found, requests };
    expect(Number(page.next)).toBeGreaterThan(cursor);
    cursor = Number(page.next);
  }
}

describe("boundedPage", () => {
  it.each([
    ["every row", () => true],
    ["every third", (row: number) => row % 3 === 0],
    ["a few at the end", (row: number) => row > 49_990],
    ["none", () => false],
  ])("gives %s exactly once, and never looks through more than its share", async (_, matching) => {
    const rows = keys(50_000);
    const { found, requests } = await readAll(rows, matching, 500);
    expect(found).toEqual(rows.filter(matching));
    for (const { examined, given } of requests) {
      expect(given).toBeLessThanOrEqual(500);
      // The first look at a few rows comes on top.
      expect(examined).toBeLessThanOrEqual(MOST_EXAMINED + 4 * 501);
    }
  });

  it("fills an ordinary page from its first look", async () => {
    const { requests } = await readAll(keys(1200), () => true, 500);
    expect(requests).toEqual([
      { examined: 501, given: 500 },
      { examined: 501, given: 500 },
      { examined: 200, given: 200 },
    ]);
  });

  it("looks few matches up instead of walking to them", async () => {
    const rare = [30_000, 30_001, 45_000];
    const lookup = (after: number) => rare.filter((row) => row > after);
    const { found, requests } = await readAll(keys(50_000), (r) => rare.includes(r), 2, lookup);
    expect(found).toEqual(rare);
    expect(requests.map(({ given }) => given)).toEqual([2, 1]);
    for (const { examined } of requests) expect(examined).toBeLessThanOrEqual(12);
  });

  it("ends where the rows do, also right after a full look", async () => {
    for (const n of [0, 1, 12, 13, MOST_EXAMINED, MOST_EXAMINED + 1]) {
      const { found } = await readAll(keys(n), (row) => row === n - 1, 2);
      expect(found).toEqual(n === 0 ? [] : [n - 1]);
    }
  });
});
