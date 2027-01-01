/**
 * Catalogue feeds for the ingest suites: the repo catalogue as the service
 * loads it, and minimal feeds resolved the way the loader resolves them.
 */
import {
  type CatalogFeed,
  type FeedDefinition,
  permissionsOf,
  toCatalogFeed,
} from "@openconditions/ingest-framework";
import { type PermittedFeed, permitAcquisition } from "../../acquisition/permit.js";
import type { AcquisitionPlan } from "../../acquisition/plan.js";
import { loadCheckoutCatalog } from "../../domains.js";

const loaded = loadCheckoutCatalog();

/**
 * The repo catalogue, with no operator mount and no remote layer, every feed
 * in it approved: the suites that test approval read their own.
 */
export const REPO_CATALOG = {
  ...loaded,
  feeds: loaded.feeds.map(permitAcquisition),
  discovered: loaded.discovered.map(permitAcquisition),
  disabled: loaded.disabled.map(permitAcquisition),
};

/** A definition of the test's own resolved as the loader does it, approved. */
export const permittedFeed = (...args: Parameters<typeof toCatalogFeed>): PermittedFeed =>
  permitAcquisition(toCatalogFeed(...args));

/** What a scheduler is given to poll `bulk` as the primary, or as a heavy process. */
export function testPlan(
  bulk: readonly CatalogFeed[],
  over: Partial<AcquisitionPlan> = {},
): Pick<
  AcquisitionPlan,
  "role" | "catalog" | "bulk" | "baseline" | "maxspeedSources" | "approvals"
> {
  return {
    role: "primary",
    catalog: REPO_CATALOG,
    bulk: bulk.map(permitAcquisition),
    baseline: [],
    maxspeedSources: [],
    approvals: new Map(),
    ...over,
  };
}

/** A feed of the repo catalogue by id; throws when there is none. */
export function repoFeed(id: string): PermittedFeed {
  const feed = [...REPO_CATALOG.feeds, ...REPO_CATALOG.discovered, ...REPO_CATALOG.disabled].find(
    (f) => f.id === id,
  );
  if (!feed) throw new Error(`no feed ${id} in the repo catalogue`);
  return feed;
}

const DEFINITION: FeedDefinition = {
  operator: "test",
  product: "events",
  name: "Test feed",
  format: "datex2",
  tier: "authoritative",
  endpoints: { main: { url: "https://example.test/feed", cadenceSec: 300 } },
  freshnessWindowSec: 900,
  license: "CC0-1.0",
  // A reviewed feed, so its grants are established, as most suites assume.
  terms: { url: "https://example.test/licence", reviewedAt: "2026-10-01" },
  attribution: "test",
  privacyUrl: "https://example.test/privacy",
};

/**
 * A roads feed resolved as the loader resolves one, from the given fields over
 * a minimal definition. A derived field given in `over` (`id`, `rights`, …)
 * wins over the derived value, so a test can name the source its records carry.
 */
export function testFeed(over: Partial<CatalogFeed> & Record<string, unknown> = {}): PermittedFeed {
  const derived = toCatalogFeed({ ...DEFINITION, ...over } as FeedDefinition, {
    domain: "roads",
    region: "lu",
    file: "feeds/roads/lu.jsonc",
    maintainers: [],
  });
  const feed = { ...derived, ...over } as CatalogFeed;
  // Rights given without their permissions keep the two consistent.
  if (over.rights && !over.permissions)
    feed.permissions = permissionsOf(feed.rights, feed.evidence);
  return permitAcquisition(feed);
}
