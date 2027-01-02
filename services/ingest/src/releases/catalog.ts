import { type SlotDescriptor, slotKey } from "@openconditions/importer-contract";
import {
  assembleCatalog,
  type Catalog,
  type ChildFeed,
  type IngestDomain,
  InvalidCatalog,
  type LocalFeed,
  readCatalogTexts,
} from "@openconditions/ingest-framework";
import { bindOrdinary, domainOf, INGEST_DOMAINS } from "../domains.js";
import { ordinarySlot } from "../importers/ordinary.js";
import type { Release } from "./release.js";

/** The domains with what their registries resolved to for a release, in place of the service's own. */
async function domainsOf(
  release: Release,
  added: ReadonlyMap<string, SlotDescriptor>,
): Promise<IngestDomain[]> {
  return Promise.all(
    INGEST_DOMAINS.map(async (domain) => ({
      ...domain,
      slots: {
        ...domain.slots,
        ...Object.fromEntries(
          [...added]
            .filter(([key]) => key.startsWith(`${domain.id}/`))
            .map(([, slot]) => [slot.id, slot]),
        ),
      },
      resolvers: await Promise.all(
        (domain.resolvers ?? []).map(async (resolver) => {
          const path = `snapshots/${resolver.id}.json`;
          const { files, sequence } = release.manifest;
          if (!files.some((file) => file.path === path)) {
            throw new InvalidCatalog(
              `release ${sequence} has no ${path}, which this service reads`,
            );
          }
          const text = (await release.read(path)).toString("utf8");
          return { ...resolver, snapshot: JSON.parse(text) as ChildFeed[] };
        }),
      ),
    })),
  );
}

/** The catalogue of a release with the instance's own feeds over it. */
export async function releaseCatalog(
  release: Release,
  local: readonly LocalFeed[] = [],
  now: Date = new Date(),
): Promise<Catalog> {
  const texts = new Map<string, string>();
  for (const { path, use } of release.manifest.files) {
    if (use !== "catalogue") continue;
    texts.set(path.replace(/^feeds\//, ""), (await release.read(path)).toString("utf8"));
  }
  const { manifest } = release;
  const added = new Map(
    manifest.ordinary.map(({ slot, products }) => [
      slot,
      ordinarySlot(INGEST_DOMAINS, slot, products, manifest.slots[slot]),
    ]),
  );
  const domains = await domainsOf(release, added);
  const catalog = assembleCatalog(
    domains,
    readCatalogTexts(`release ${manifest.sequence}`, texts, domains),
    { local, now },
  );
  for (const feed of allFeeds(catalog)) {
    const slot = added.get(slotKey(feed.domain, feed.format));
    if (!slot) continue;
    if (feed.catalog || Object.values(feed.endpoints).some((endpoint) => endpoint.plan))
      throw new InvalidCatalog(`${feed.id} needs ordinary endpoints without a plan`);
    if (domainOf(feed).slots[slot.id] !== slot) bindOrdinary(feed, slot);
  }
  return catalog;
}

function allFeeds(catalog: Catalog) {
  return [
    ...catalog.feeds,
    ...catalog.sources,
    ...catalog.disabled,
    ...catalog.discovered,
    ...catalog.retired,
    ...catalog.overridden,
  ];
}

/** No local definitions participate in the identities the publisher must account for. */
export function feedIdsOf(catalog: Catalog): string[] {
  return [...new Set(allFeeds(catalog).map((feed) => feed.id))].sort();
}
