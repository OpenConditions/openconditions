import { fileURLToPath } from "node:url";
import { readCatalogDir, toCatalogFeed } from "@openconditions/ingest-framework";
import { type RoadFeed, roadsDomain } from "@openconditions/roads";

const REPO_FEEDS = fileURLToPath(new URL("../../../../feeds", import.meta.url));

/** A road feed of the catalogue, read as a complete snapshot (the path that carries versions). */
export function completeRoadFeed(id: string): RoadFeed {
  const { files } = readCatalogDir(REPO_FEEDS, [roadsDomain], { otherDomains: "ignore" });
  const found = files
    .flatMap((file) =>
      file.feeds.map((def) =>
        toCatalogFeed(def, {
          domain: file.domain,
          region: file.region,
          file: file.path,
          maintainers: file.maintainers,
        }),
      ),
    )
    .find((f) => f.id === id);
  if (!found) throw new Error(`no feed ${id}`);
  return { ...found, snapshot: { completeness: "complete" } } as RoadFeed;
}
