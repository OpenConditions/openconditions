import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { coreLog } from "@openconditions/core/server";
import {
  NATIVE_PLATFORMS,
  type NativePlatform,
  sha256Schema,
} from "@openconditions/importer-contract";
import { z } from "zod";
import { HOST_PLATFORM, verifyFile } from "./artifacts.js";

/** What a Node reader is started by on one platform. */
interface Launcher {
  platform: NativePlatform;
  file: string;
  digest: string;
  bytes: number;
}

export type InstalledLauncher = Launcher & { path: string };

/** Lists the launchers of an image, beside them. */
export const LAUNCHERS = "launchers.json";

const launchersSchema = z.array(
  z.strictObject({
    platform: z.enum(NATIVE_PLATFORMS),
    file: z.string().regex(/^[a-z0-9][a-z0-9.-]*$/),
    digest: sha256Schema,
    bytes: z.int().positive(),
  }),
);

/**
 * The launcher for this host: it gives up signalling any other process, and
 * becomes Node. It is the image's own, beside the bundle, whatever release the
 * readers are of; a checkout has it once `importers/build.sh` has run, and only
 * Linux has one at all.
 */
async function findLauncher(): Promise<InstalledLauncher | undefined> {
  const own = ({ platform }: Launcher) => platform === HOST_PLATFORM;
  if (HOST_PLATFORM === undefined) return undefined;
  if (import.meta.url.endsWith(".ts")) {
    const tool = new URL("../../tools/build-importers.ts", import.meta.url).href;
    const { builtLaunchers }: typeof import("../../tools/build-importers.js") = await import(tool);
    return (await builtLaunchers()).find(own);
  }
  const at = (file: string) => fileURLToPath(new URL(`./launchers/${file}`, import.meta.url));
  const listed = launchersSchema.parse(JSON.parse(await readFile(at(LAUNCHERS), "utf8"))).find(own);
  return listed && { ...listed, path: at(listed.file) };
}

let found: Promise<InstalledLauncher | undefined> | undefined;

/**
 * The path of it, its bytes checked each time a reader is to start by it; without
 * one the reader shares the service's user unhindered. Throws where it is not
 * what the image lists.
 */
export async function confine(): Promise<string | undefined> {
  found ??= findLauncher().then((launcher) => {
    if (launcher === undefined) {
      coreLog.warn(
        "[importer] readers can signal this process here: importers/build.sh builds what keeps them from it on Linux",
      );
    }
    return launcher;
  });
  const launcher = await found;
  if (launcher === undefined) return undefined;
  await verifyFile("the launcher of the importers", launcher);
  return launcher.path;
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
