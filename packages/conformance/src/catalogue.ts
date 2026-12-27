/**
 * A domain's catalogue for parser tests, including disabled feeds. Inject
 * the loader so conformance stays independent of the ingest framework.
 */
export function testCatalogue<
  Domain extends { id: string },
  Definition,
  Region,
  Maintainer,
  Groups,
  Feed extends { id: string },
>(
  dir: string,
  domain: Domain,
  readCatalogDir: (
    dir: string,
    domains: Domain[],
    options: { otherDomains: "ignore" },
  ) => {
    files: {
      path: string;
      domain: string;
      region: Region;
      maintainers: Maintainer[];
      feeds: Definition[];
    }[];
    credentials: { groups: Groups };
  },
  toCatalogFeed: (
    definition: Definition,
    origin: {
      file: string;
      domain: string;
      region: Region;
      maintainers: Maintainer[];
      shared: Groups;
    },
  ) => Feed,
) {
  let cached: Map<string, Feed> | undefined;

  function catalogue(): ReadonlyMap<string, Feed> {
    if (cached) return cached;
    const { files, credentials } = readCatalogDir(dir, [domain], { otherDomains: "ignore" });
    const feeds = new Map<string, Feed>();
    for (const file of files) {
      for (const definition of file.feeds) {
        const feed = toCatalogFeed(definition, {
          domain: file.domain,
          region: file.region,
          file: file.path,
          maintainers: file.maintainers,
          shared: credentials.groups,
        });
        feeds.set(feed.id, feed);
      }
    }
    cached = feeds;
    return cached;
  }

  function catalogFeed(id: string): Feed {
    const feed = catalogue().get(id);
    if (feed === undefined) throw new Error(`no feed ${id} in feeds/${domain.id}`);
    return structuredClone(feed);
  }

  return { catalogue, catalogFeed };
}
