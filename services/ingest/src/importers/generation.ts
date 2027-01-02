import { slotFacts } from "@openconditions/importer-contract";
import type { CatalogFeed, ListedFile } from "@openconditions/ingest-framework";
import { slotOf } from "../domains.js";
import { acquire } from "./plan.js";
import type { ImporterRunner } from "./runner.js";

/**
 * The files an index lists, by the plan of its slot's reader: the plan is
 * answered with the index the host holds, and each file it then asks for is
 * noted, not fetched. So one reading of an index costs no request, two readings
 * can be compared by the host alone, and the child is free again before the
 * first file is asked for.
 */
export async function listGeneration(
  runner: ImporterRunner,
  feed: CatalogFeed,
  index: Buffer,
  fetchedAt: string,
  signal?: AbortSignal,
): Promise<ListedFile[]> {
  const slot = slotOf(feed);
  if (slotFacts(slot).delivery !== "generation") {
    throw new Error(`feed ${feed.id}: format ${slot.id} lists no files`);
  }
  const files: ListedFile[] = [];
  await acquire(runner, {
    feed,
    facts: { fetchedAt, cadenceSec: feed.cadenceSec },
    port: {
      async perform({ operation, arguments: stated, url }) {
        if (operation === "index") return { status: 200, body: index, fetchedAt };
        const { size, md5 } = stated;
        if (typeof size !== "number" || typeof md5 !== "string") {
          throw new Error(`feed ${feed.id}: a file without its size and digest`);
        }
        files.push({ url, size, md5, stated });
        return { status: 200, fetchedAt };
      },
    },
    ...(signal ? { signal } : {}),
  });
  return files;
}
