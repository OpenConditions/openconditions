import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deserialize, serialize } from "node:v8";
import { gunzipSync, gzipSync } from "node:zlib";
import { entryOf, sourceArtifacts, writeArtifact } from "../../../tools/build-importers.js";
import type { ArtifactSource, InstalledArtifact } from "../../importers/artifacts.js";
import type { Compiled } from "../../importers/decode.js";
import { createImporterRunner, type ImporterRunner } from "../../importers/runner.js";

/** Built once per test file: every runner of the file runs the same bytes. */
const sources = sourceArtifacts();

/** The family whose one shipped reader is native. */
export const MEASURED = "roads/datex2-measured";

let oracle: Promise<InstalledArtifact> | undefined;

/** The TypeScript reader the native one is held to, built as an importer of its own. */
export function measuredOracle(): Promise<InstalledArtifact> {
  const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
  oracle ??= writeArtifact({
    family: MEASURED,
    entry: entryOf(join(repo, "packages/roads/src/__tests__/oracle/importer.ts")),
    directory: join(repo, "node_modules/.cache/openconditions-importers/oracle"),
    name: (digest) => `measured.${digest.slice(0, 16)}.mjs`,
    slots: [
      {
        slot: MEASURED,
        modes: ["full", "stream", "reference"],
        decoders: ["datex2-sites", "france-comptage-csv"],
        plan: false,
      },
    ],
  });
  return oracle;
}

/** The native reader of measured traffic; undefined where none is built or this host contains none. */
export function measuredNative(): Promise<InstalledArtifact | undefined> {
  return sources.current(MEASURED).catch((err: unknown) => {
    // Set where the native reader must be tested, so its absence never passes for success.
    if (process.env["OPENCONDITIONS_NATIVE_IMPORTERS"] === "required") throw err;
    return undefined;
  });
}

/** As a checkout has them, with the TypeScript reader standing in for a native one it lacks. */
const artifacts: ArtifactSource = {
  current: async (family) =>
    family === MEASURED
      ? ((await measuredNative()) ?? (await measuredOracle()))
      : sources.current(family),
};

/**
 * A runner of its own over the working tree's readers, for a test that ends
 * or replaces its children. Any other test uses the process's shared one.
 */
export function testImporters(
  opts: Omit<Parameters<typeof createImporterRunner>[0], "artifacts"> = {},
): ImporterRunner {
  return createImporterRunner({ artifacts, ...opts });
}

/** What a compiled table or index holds: only a test may look. */
export const readCompiled = <T>({ data }: Compiled): T => deserialize(gunzipSync(data)) as T;

/** A table written in a test, as the reader of `importer` compiles its own. */
export function compileTable(table: unknown, importer: string): Compiled {
  const data = gzipSync(serialize(table));
  return { data, digest: createHash("sha256").update(data).digest("hex"), importer };
}
