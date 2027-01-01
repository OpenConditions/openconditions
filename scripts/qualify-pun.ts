import { pathToFileURL } from "node:url";
import { createFetchState, fetchEndpoint, PUN_BUDGET } from "@openconditions/ingest-framework";
import { loadIngestCatalog, slotOf } from "../services/ingest/src/domains.js";
import { listGeneration } from "../services/ingest/src/importers/generation.js";
import { importers } from "../services/ingest/src/importers/installed.js";
import { withCommandWork } from "../services/ingest/src/ops/command-work.js";
import { parseMainPayloads } from "../services/ingest/src/pipeline/parse.js";

/** Full frozen mirror generation only; no publication, cache acceptance or catalogue activation. */
export async function qualifyPun(argv: readonly string[]): Promise<void> {
  if (argv.length !== 1 || argv[0] !== "--full-generation")
    throw Error("Qualification requires explicit --full-generation flag");
  const REPO_CATALOG = await loadIngestCatalog({});
  const feed = [...REPO_CATALOG.feeds, ...REPO_CATALOG.disabled].find(
    (f) => f.id === "it-agid-pun-charging",
  );
  if (!feed) throw Error("PUN catalogue entry missing");
  const started = Date.now();
  const result = await withCommandWork("qualify-pun", (work) =>
    work(feed, ({ fetch, signal, accounts }) =>
      fetchEndpoint(feed, "main", fetch, {
        slot: slotOf(feed),
        readIndex: (index, at) => listGeneration(importers(), feed, index, at, signal),
        accounts,
        signal,
        state: createFetchState(),
        env: {},
      }),
    ),
  );
  if (result.status !== "fetched") throw Error("PUN full generation was not acquired");
  const { output } = await parseMainPayloads(feed, result.buffers, new Date().toISOString());
  if (output.features.length === 0) throw Error("PUN empty qualification output");
  console.log(
    JSON.stringify({
      status: result.status,
      elapsedMs: Date.now() - started,
      budget: PUN_BUDGET,
      published: false,
      features: output.features.length,
      resourceUsage: process.resourceUsage(),
    }),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await qualifyPun(process.argv.slice(2));
