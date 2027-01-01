import {
  assembleCatalog,
  type Catalog,
  type ChildFeed,
  type IngestDomain,
  InvalidCatalog,
  type LocalFeed,
  readCatalogTexts,
} from "@openconditions/ingest-framework";
import { INGEST_DOMAINS } from "../domains.js";
import type { Release } from "./release.js";

/** The domains with what their registries resolved to for a release, in place of the service's own. */
async function domainsOf(release: Release): Promise<IngestDomain[]> {
  return Promise.all(
    INGEST_DOMAINS.map(async (domain) => ({
      ...domain,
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
  return assembleCatalog(
    await domainsOf(release),
    readCatalogTexts(`release ${release.manifest.sequence}`, texts, INGEST_DOMAINS),
    { local, now },
  );
}
