import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HOST_PAIR } from "../releases/host.js";

/** The packaged Core entry points and all their shared chunks, apart from the reader release. */
export function fingerprint(directory: string, source = false) {
  const files = readdirSync(directory, { recursive: source, encoding: "utf8" })
    .filter((name) =>
      source ? name.endsWith(".ts") && !name.includes("__tests__/") : name.endsWith(".js"),
    )
    .sort();
  if (!files.length) throw new Error("no ingest build files found");
  const digest = createHash("sha256");
  for (const name of files) {
    const bytes = readFileSync(join(directory, name));
    digest.update(name).update("\0").update(String(bytes.length)).update("\0").update(bytes);
  }
  return digest.digest("hex");
}

// Snapshot once as the process loads, before any admission. In a checkout
// distinguish the ingest sources from a packaged build of the same version.
export const CORE_BUILD = import.meta.url.endsWith(".ts")
  ? `${HOST_PAIR.core}:source:${fingerprint(join(import.meta.dirname, ".."), true)}`
  : `${HOST_PAIR.core}:sha256:${fingerprint(import.meta.dirname)}`;
