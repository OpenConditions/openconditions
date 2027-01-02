import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { ACCEPTANCE_FEEDS } from "../../integrations/acceptance/src/boxes.js";
import { reviewedConfiguration } from "../../integrations/acceptance/src/reviews.js";
import { selecting } from "../../services/ingest/src/__tests__/helpers/selection.js";
import { nextState, planAcquisition } from "../../services/ingest/src/acquisition/plan.js";
import { NO_STATE } from "../../services/ingest/src/acquisition/stored.js";
import { loadCheckoutCatalog } from "../../services/ingest/src/domains.js";
import { configurationFileSchema } from "../../services/ingest/src/instance/configuration.js";
import { REVIEWS, renderAcceptanceReviews } from "../gen-acceptance-reviews.js";

it("holds a review of every acceptance feed as the catalogue has it now", async () => {
  // Read what changed about the feed, then run `pnpm gen:acceptance-reviews`.
  expect(readFileSync(REVIEWS, "utf8")).toBe(await renderAcceptanceReviews());
});

it("gives a new instance a configuration its ingest approves, and no other instance", () => {
  const catalog = loadCheckoutCatalog();
  const file = configurationFileSchema.parse(
    reviewedConfiguration("maps.example.org", ACCEPTANCE_FEEDS),
  );
  const feeds = Object.entries(file.feeds)
    .map(([id, { review }]) => `${id}@${review}`)
    .join(",");
  const approved = (instance: string) => {
    const selection = selecting(catalog, instance, { feeds });
    const { approvals } = nextState(selection, NO_STATE);
    return planAcquisition(selection, approvals, new Map()).bulk.map((f) => f.id);
  };
  expect(approved("maps.example.org").sort()).toEqual([...ACCEPTANCE_FEEDS].sort());
  expect(approved("other.example.org")).toEqual([]);
});
