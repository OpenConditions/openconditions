import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { coreLog } from "@openconditions/core/server";
import type { NativePlatform } from "@openconditions/importer-contract";
import { HOST_PLATFORM } from "./artifacts.js";

/** The executable a Node reader runs under on a platform, beside the importers of a build. */
export const confineFile = (platform: NativePlatform) => `confine.${platform}`;

/**
 * What keeps a Node reader from every other process: it gives up signalling them
 * and becomes Node. In a bundle it lies beside the importers; a checkout has it
 * once `importers/build.sh` has run, and only Linux has one at all.
 */
function findConfine(): string | undefined {
  if (HOST_PLATFORM === undefined) return undefined;
  const at = import.meta.url.endsWith(".ts")
    ? new URL(`../../../../importers/dist/${HOST_PLATFORM}/confine`, import.meta.url)
    : new URL(`./importers/${confineFile(HOST_PLATFORM)}`, import.meta.url);
  const path = fileURLToPath(at);
  return existsSync(path) ? path : undefined;
}

let found: { path: string | undefined } | undefined;

/** The path of it, looked for once; without one the reader shares the service's user unhindered. */
export function confine(): string | undefined {
  if (found === undefined) {
    found = { path: findConfine() };
    if (found.path === undefined) {
      coreLog.warn(
        "[importer] readers can signal this process here: importers/build.sh builds what keeps them from it on Linux",
      );
    }
  }
  return found.path;
}

/**
 * Why Node readers cannot run on this runtime; undefined where they can. Before
 * version 25 Node's permission model does not cover the network, and a reader
 * that could open a socket could pass on what it reads.
 */
export function nodeUnfit(
  flags: Pick<ReadonlySet<string>, "has"> = process.allowedNodeEnvironmentFlags,
  version: string = process.version,
): string | undefined {
  return flags.has("--allow-net")
    ? undefined
    : `importers need Node.js 25 or later: ${version} cannot keep them from the network`;
}

/**
 * Throws unless the kernel, asked about a process, says that it can gain no
 * privilege and is under a system call filter more than this one is.
 */
export async function assertFiltered(pid: number | undefined): Promise<void> {
  const [child, host] = await Promise.all(
    [String(pid), "self"].map((of) => readFile(`/proc/${of}/status`, "utf8")),
  );
  const field = (status: string | undefined, name: string) =>
    Number(new RegExp(`^${name}:\\s*(\\d+)$`, "m").exec(status ?? "")?.[1]);
  // A container has a filter on everything in it already: the reader's is one more.
  const own = field(child, "Seccomp_filters") > field(host, "Seccomp_filters");
  if (field(child, "NoNewPrivs") !== 1 || !own) {
    throw new Error("runs without the containment it names");
  }
}
