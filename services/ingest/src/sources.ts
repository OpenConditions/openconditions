import {
  type Catalog,
  materializeCatalogChildren,
  resolveAttribution,
} from "@openconditions/ingest-framework";
import type { SourceEntry } from "@openconditions/storage";
import { INGEST_DOMAINS } from "./domains.js";

/**
 * Every source the catalogue states rights for: the feeds it offers, active,
 * and the ones it does not, inactive, whose stored records still follow their
 * rights as they are now. Those are disabled feeds, the children a catalogue
 * no longer approves (a disabled one's included) and the parents captured
 * display credits name. A source no layer holds any more is not listed: its
 * row keeps the rights last known. Whether the operator approved a feed is
 * recorded apart from this (`source_approval`).
 * An attribution's `{year}` is the year of `at`, the boot that syncs them:
 * the stored credit is only the fallback of a reading that carries none.
 */
export function catalogueSources(catalog: Catalog, at: Date = new Date()): SourceEntry[] {
  const offered = new Set(catalog.feeds.map((feed) => feed.id));
  // The loader resolves an enabled catalogue only.
  const retired = materializeCatalogChildren(
    catalog.disabled.filter((feed) => feed.catalog?.approvedChildren !== undefined),
    INGEST_DOMAINS,
  );
  const sources = new Map(
    [
      ...catalog.feeds,
      ...catalog.discovered,
      ...catalog.disabled,
      ...retired.scheduled,
      ...retired.discovered,
      ...catalog.sources,
    ]
      .toReversed()
      .map((feed) => [feed.id, feed]),
  );
  return [...sources.values()].map((feed) => ({
    ...feed,
    attribution: resolveAttribution(feed.attribution, at),
    active: offered.has(feed.id),
  }));
}
