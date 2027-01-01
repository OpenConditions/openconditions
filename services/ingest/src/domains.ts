import { fileURLToPath } from "node:url";
import { type SlotDescriptor, type SlotFacts, slotFacts } from "@openconditions/importer-contract";
import {
  type Catalog,
  type CatalogFeed,
  type CatalogResolver,
  type IngestDomain,
  loadCatalog,
  withResolvers,
} from "@openconditions/ingest-framework";
import { autobahnIndexResolver, wzdxRegistryResolver } from "@openconditions/roads/resolvers";
import { DOMAINS } from "./importers/registry.js";

/** The registry catalogues each domain's feeds may be found in. */
const RESOLVERS: Readonly<Record<string, readonly CatalogResolver[]>> = {
  roads: [autobahnIndexResolver, wzdxRegistryResolver],
};

/** The domains this service ingests, with their catalogue resolvers. */
export const INGEST_DOMAINS: readonly IngestDomain[] = DOMAINS.map((domain) =>
  withResolvers(domain, RESOLVERS[domain.id] ?? []),
);

/** The catalogue of a source checkout, as its authors write it, for tools and tests. */
export function loadCheckoutCatalog(): Catalog {
  return loadCatalog(INGEST_DOMAINS, fileURLToPath(new URL("../../../feeds", import.meta.url)));
}

/** The domain a feed belongs to; throws for one this service does not ingest. */
export function domainOf(feed: Pick<CatalogFeed, "id" | "domain">): IngestDomain {
  const domain = INGEST_DOMAINS.find((d) => d.id === feed.domain);
  if (!domain) throw new Error(`feed ${feed.id}: unknown domain ${feed.domain}`);
  return domain;
}

/** An ordinary release slot travels with copies of the feed, never in the catalogue JSON or in a global registry. */
const ORDINARY: unique symbol = Symbol("ordinary slot");

export function bindOrdinary(feed: CatalogFeed, slot: SlotDescriptor): void {
  Object.assign(feed, { [ORDINARY]: { domain: feed.domain, slot } });
}

/** What the slot of a feed's format declares; throws for an unknown domain or format. */
export function slotOf(feed: Pick<CatalogFeed, "id" | "domain" | "format">): SlotDescriptor {
  const { slots } = domainOf(feed);
  const bound = (feed as { [ORDINARY]?: { domain: string; slot: SlotDescriptor } })[ORDINARY];
  const slot = Object.hasOwn(slots, feed.format)
    ? slots[feed.format]
    : bound?.domain === feed.domain && bound.slot.id === feed.format
      ? bound.slot
      : undefined;
  if (!slot) throw new Error(`feed ${feed.id}: unknown ${feed.domain} format ${feed.format}`);
  return slot;
}

/** What a feed's slot covers, proves and costs. */
export const factsOf = (feed: Pick<CatalogFeed, "id" | "domain" | "format">): SlotFacts =>
  slotFacts(slotOf(feed));
