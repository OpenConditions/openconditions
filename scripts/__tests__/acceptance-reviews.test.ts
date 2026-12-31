import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ACCEPTANCE_FEEDS } from "../../integrations/acceptance/src/boxes.js";
import { reviewedEntry } from "../../integrations/acceptance/src/reviews.js";
import { nextState, planAcquisition } from "../../services/ingest/src/acquisition/plan.js";
import { readSelection } from "../../services/ingest/src/acquisition/selection.js";
import { NO_STATE } from "../../services/ingest/src/acquisition/stored.js";
import { loadIngestCatalog } from "../../services/ingest/src/domains.js";
import { REVIEWS, renderAcceptanceReviews } from "../gen-acceptance-reviews.js";

it("holds a review of every acceptance feed as the catalogue has it now", async () => {
  // Read what changed about the feed, then run `pnpm gen:acceptance-reviews`.
  expect(readFileSync(REVIEWS, "utf8")).toBe(await renderAcceptanceReviews());
});

it("prints entries a new instance's ingest approves, and no other instance's", async () => {
  const catalog = await loadIngestCatalog({});
  const value = ACCEPTANCE_FEEDS.map((id) => reviewedEntry("maps.example.org", id)).join(",");
  const approved = (instance: string) => {
    const selection = readSelection(catalog, instance, { OPENCONDITIONS_INGEST_FEEDS: value });
    const { approvals } = nextState(selection, NO_STATE);
    return planAcquisition(selection, approvals, new Map()).bulk.map((f) => f.id);
  };
  expect(approved("maps.example.org").sort()).toEqual([...ACCEPTANCE_FEEDS].sort());
  expect(approved("other.example.org")).toEqual([]);
});
