import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { directoryRelease, type Release } from "../releases/release.js";
import { type ArtifactSource, releaseArtifacts } from "./artifacts.js";
import { createImporterRunner, type ImporterRunner } from "./runner.js";

/** Whether this runs from the sources instead of from a bundle with its release beside it. */
const CHECKOUT = import.meta.url.endsWith(".ts");

const tool = <T>(name: string) =>
  import(new URL(`../../tools/${name}.ts`, import.meta.url).href) as Promise<T>;

let image: Promise<Release> | undefined;

/**
 * The release the image carries beside the bundle this runs from. A source
 * checkout has none, and builds one from the working tree when it is asked for.
 */
export function imageRelease(): Promise<Release> {
  image ??= (async () => {
    if (!CHECKOUT) return directoryRelease(dirname(fileURLToPath(import.meta.url)));
    const { buildRelease } =
      await tool<typeof import("../../tools/build-release.js")>("build-release");
    const directory = fileURLToPath(
      new URL("../../../../node_modules/.cache/openconditions-release", import.meta.url),
    );
    await buildRelease(directory);
    return directoryRelease(directory);
  })();
  return image;
}

let installed: ArtifactSource | undefined;

/** What the process's shared runner reads with from now on: the release this process adopted. */
export function useArtifacts(artifacts: ArtifactSource): void {
  installed = artifacts;
}

let checkout: Promise<ArtifactSource> | undefined;

/** The adopted release's readers; before one is, the image's, or each as the working tree has it. */
const current: ArtifactSource = {
  async current(family) {
    if (installed !== undefined) return installed.current(family);
    checkout ??= CHECKOUT
      ? tool<typeof import("../../tools/build-importers.js")>("build-importers").then((m) =>
          m.sourceArtifacts(),
        )
      : imageRelease().then(releaseArtifacts);
    return (await checkout).current(family);
  },
};

let shared: ImporterRunner | undefined;

/**
 * The process's one runner, started on first use. Polls, on-demand reads and
 * operator commands share it, so its lanes bound the memory of all of them.
 */
export function importers(): ImporterRunner {
  shared ??= createImporterRunner({ artifacts: current });
  return shared;
}

/** Ends the shared runner's children, where it was ever started. */
export async function closeImporters(): Promise<void> {
  const runner = shared;
  shared = undefined;
  await runner?.close();
}
