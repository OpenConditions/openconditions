import { fileURLToPath } from "node:url";
import { type ArtifactSource, installedArtifacts } from "./artifacts.js";
import { createImporterRunner, type ImporterRunner } from "./runner.js";

/**
 * The readers beside the bundle this runs from: `dist/importers`, which the
 * ingest build fills. A source checkout has none, and builds each from the
 * working tree when it is first asked for.
 */
function shippedArtifacts(): ArtifactSource {
  if (!import.meta.url.endsWith(".ts")) {
    return installedArtifacts(fileURLToPath(new URL("./importers", import.meta.url)));
  }
  const tool = new URL("../../tools/build-importers.ts", import.meta.url).href;
  let source: Promise<ArtifactSource> | undefined;
  return {
    async current(family) {
      source ??= import(tool).then((m: { sourceArtifacts(): ArtifactSource }) =>
        m.sourceArtifacts(),
      );
      return (await source).current(family);
    },
  };
}

let shared: ImporterRunner | undefined;

/**
 * The process's one runner, started on first use. Polls, on-demand reads and
 * operator commands share it, so its lanes bound the memory of all of them.
 */
export function importers(): ImporterRunner {
  shared ??= createImporterRunner({ artifacts: shippedArtifacts() });
  return shared;
}

/** Ends the shared runner's children, where it was ever started. */
export async function closeImporters(): Promise<void> {
  const runner = shared;
  shared = undefined;
  await runner?.close();
}
