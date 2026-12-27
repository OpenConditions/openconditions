import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lintFeeds } from "../feeds-lint.js";
import { FEEDS_DIR } from "../lib/catalog-paths.js";
import { testDirectory } from "./test-directory.js";

describe("feeds:lint", () => {
  it("finds no error in the repo catalogue", () => {
    expect(lintFeeds(FEEDS_DIR).errors).toEqual([]);
  });

  it("reports a syntax error and a lint error as errors", () => {
    const dir = testDirectory("feeds-lint-");
    mkdirSync(join(dir, "roads"));
    writeFileSync(join(dir, "rights-pending-review.json"), '{ "feeds": [] }');
    writeFileSync(join(dir, "roads", "nl.jsonc"), '{ "feeds": [ }');
    expect(lintFeeds(dir).errors.join("\n")).toMatch(/nl\.jsonc:1:/);

    writeFileSync(join(dir, "roads", "nl.jsonc"), '{ "feeds": [] }');
    expect(lintFeeds(dir).errors).toEqual([
      `${join(dir, "roads", "nl.jsonc")}: $schema must be "../schema/roads.schema.json"`,
    ]);
  });

  it.each([{ feeds: ["b", "a"] }, { feeds: ["a", "a"] }])(
    "refuses unsorted or repeated pending-review ids in %j",
    (list) => {
      const dir = testDirectory("feeds-lint-");
      writeFileSync(join(dir, "rights-pending-review.json"), JSON.stringify(list));
      expect(lintFeeds(dir).errors).toEqual([
        "feeds/rights-pending-review.json: feeds must be sorted and unique",
      ]);
    },
  );
});
