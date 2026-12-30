import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ACCEPTANCE_FEEDS } from "../integrations/acceptance/src/boxes.js";
import {
  descriptionDigest,
  REVIEW_VERSION,
  reviewDescription,
} from "../services/ingest/src/acquisition/review.js";
import { loadIngestCatalog } from "../services/ingest/src/domains.js";

/**
 * The reviews the OpenMapX acceptance program presents for its feeds. An
 * unattended installation may only approve what someone read: a change of this
 * file is that reading, made in the pull request that changes a feed's terms
 * or requests. `--write` regenerates it; without it a stale file exits 1.
 */
export const REVIEWS = fileURLToPath(
  new URL("../integrations/acceptance/src/reviewed-feeds.json", import.meta.url),
);

export async function renderAcceptanceReviews(): Promise<string> {
  const catalog = await loadIngestCatalog({});
  const feeds = [...ACCEPTANCE_FEEDS].sort().map((id) => {
    const feed = catalog.feeds.find((f) => f.id === id);
    if (!feed) throw new Error(`acceptance feed ${id} is not one the catalogue offers`);
    return [id, descriptionDigest(reviewDescription(feed, catalog))];
  });
  return `${JSON.stringify({ version: REVIEW_VERSION, feeds: Object.fromEntries(feeds) }, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const next = await renderAcceptanceReviews();
  if (process.argv.includes("--write")) {
    writeFileSync(REVIEWS, next);
    console.info("✓ acceptance reviews written");
  } else if (readFileSync(REVIEWS, "utf8") !== next) {
    console.error(
      "✗ An acceptance feed's terms or requests changed. Read the change, then run pnpm gen:acceptance-reviews",
    );
    process.exit(1);
  }
}
