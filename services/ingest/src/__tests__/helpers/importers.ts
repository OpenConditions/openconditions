import { createHash } from "node:crypto";
import { deserialize, serialize } from "node:v8";
import { gunzipSync, gzipSync } from "node:zlib";
import { sourceArtifacts } from "../../../tools/build-importers.js";
import type { Compiled } from "../../importers/decode.js";
import { createImporterRunner, type ImporterRunner } from "../../importers/runner.js";

/** Built once per test file: every runner of the file runs the same bytes. */
const artifacts = sourceArtifacts();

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
