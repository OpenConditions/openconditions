import { rmSync } from "node:fs";
import { onTestFinished } from "vitest";
import * as fixture from "./tuf-fixture.js";

// The independent interop runner owns its own TMPDIR. Register only paths
// allocated here, before any fixture writes or signing can fail.
export function tempDir(prefix: string): string {
  const path = fixture.tempDir(prefix);
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

export function writeRegistryDir(entries: object[]) {
  return fixture.writeRegistryDir(entries, tempDir("oc-registry-"));
}

export function buildRepo(options: fixture.BuildRepoOptions) {
  return fixture.buildRepo({ ...options, repoDir: options.repoDir ?? tempDir("oc-tuf-repo-") });
}
