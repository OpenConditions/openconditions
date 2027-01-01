import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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

/** What a file is listed by where it is taken as it is now. */
export async function launcherAt(
  path: string,
  platform: NativePlatform,
): Promise<InstalledLauncher> {
  const bytes = await readFile(path);
  const digest = createHash("sha256").update(bytes).digest("hex");
  return { platform, file: `confine.${platform}`, digest, bytes: bytes.length, path };
}

/**
 * The launcher for this host: it gives up signalling any other process, and
 * becomes Node. It is the image's own, beside the bundle, whatever release the
 * readers are of; a checkout has it once `importers/build.sh` has run, and only
 * Linux has one at all.
 */
async function findLauncher(): Promise<InstalledLauncher | undefined> {
  if (HOST_PLATFORM === undefined) return undefined;
  const from = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  if (import.meta.url.endsWith(".ts")) {
    const built = from(`../../../../importers/dist/${HOST_PLATFORM}/confine`);
    return existsSync(built) ? launcherAt(built, HOST_PLATFORM) : undefined;
  }
  const list: unknown = JSON.parse(await readFile(from(`./launchers/${LAUNCHERS}`), "utf8"));
  const listed = launchersSchema.parse(list).find(({ platform }) => platform === HOST_PLATFORM);
  return listed && { ...listed, path: from(`./launchers/${listed.file}`) };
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
 * What is missing for a process to be held, from what the kernel says of it and of
 * this one in `/proc/<pid>/status`: it can gain no privilege, and is under one
 * system call filter more than this one.
 */
export function unfiltered(child: string, host: string): string | undefined {
  const field = (status: string, name: string) => {
    const value = new RegExp(`^${name}:\\s*(\\d+)$`, "m").exec(status)?.[1];
    return value === undefined ? undefined : Number(value);
  };
  const [filters, own] = [child, host].map((status) => field(status, "Seccomp_filters"));
  // Older kernels say whether there is any, and a container has one on everything in it already.
  if (filters === undefined || own === undefined) {
    return "cannot be seen to be contained: importers need Linux 5.9 or later, whose kernel says how many system call filters a process is under";
  }
  return field(child, "NoNewPrivs") === 1 && filters > own
    ? undefined
    : "runs without the containment it names";
}

/** Throws unless the kernel says that a process is held; see {@link unfiltered}. */
export async function assertFiltered(pid: number | undefined): Promise<void> {
  const [child = "", host = ""] = await Promise.all(
    [String(pid), "self"].map((of) => readFile(`/proc/${of}/status`, "utf8")),
  );
  const problem = unfiltered(child, host);
  if (problem !== undefined) throw new Error(problem);
}
