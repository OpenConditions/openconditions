import { expect, it } from "vitest";
import { baseDistribution } from "../lib/feed-discovery/normalize.js";
import { buildReport } from "../lib/feed-discovery/rank.js";
import { markdown } from "../lib/feed-discovery/report.js";

const now = new Date(0);
const distribution = {
  ...baseDistribution("latvia", "roads"),
  countries: ["LV"],
  title: "Roadworks",
  formats: ["XML"],
  downloadUrls: ["https://example.org/data"],
  licenses: { origin: "distribution" as const, declarations: ["cc0-10"] },
};

it.each(["constructor", "toString", "__proto__"])(
  "keeps the unknown license %s unverified and printable",
  (token) => {
    const report = buildReport(
      [{ ...distribution, licenses: { origin: "distribution", declarations: [token] } }],
      [],
      now,
    );
    expect(markdown(report)).toContain("License: unmapped");
    expect(report.candidates[0]?.license).toEqual({ state: "unmapped", public: false });
  },
);

it("reserves natural collision suffixes before linking redacted IDs across catalogs", () => {
  const url = "https://example.org/a";
  const entries = ["?view=1", "?view=2", "?view=3", ":collision-2", ":collision-4"].map(
    (suffix) => ({ ...distribution, distributionId: url + suffix }),
  );
  const sources = [...entries, { ...distribution, catalog: "belgium" as const }];
  const report = buildReport(sources, [], now);
  const related = report.candidates.find((c) => c.catalog === "belgium")?.relatedCandidates;
  expect(related).toEqual(
    ["", ":collision-2", ":collision-3", ":collision-4", ":collision-5"].map(
      (suffix) => `latvia:roads:${url}${suffix}`,
    ),
  );
  expect(report.collisions).toBe(2);
  expect(buildReport(sources.reverse(), [], now)).toEqual(report);
  expect(JSON.stringify(report)).not.toContain("view=");
});

it.each([
  ["open feed", "research_gap"],
  ["open feeds", "research_gap"],
  ["fee-required", "review_constraints"],
  ["usage fees", "review_constraints"],
  ["contractual access", "review_constraints"],
])("ranks %s without confusing feed descriptions with fees", (rights, priority) => {
  expect(
    buildReport([{ ...distribution, rights: [rights] }], [], now).candidates[0]?.priority,
  ).toBe(priority);
});
