import type { HostSupport } from "@openconditions/importer-contract";
import pins from "../../importer-pins.json" with { type: "json" };
import { readerMismatch } from "../importers/registry.js";
import { RELEASE_SUPPORT, type Release, readDirectory, sha256 } from "./content.js";
import { CORE_VERSION, readPins } from "./host.js";

export {
  assertContent,
  contentAt,
  RELEASE_MANIFEST,
  type Release,
  type ReleaseVoucher,
  readPlainFile,
  sha256,
  withPlainFile,
} from "./content.js";

/** Pins are a decision of the image that retested them, never of an incoming release. */
export function hostSupport(
  core: string,
  qualified: readonly { core: string; digest: string }[],
): HostSupport {
  const tested = new Set(qualified.filter((pin) => pin.core === core).map((pin) => pin.digest));
  return {
    core,
    readerMismatch,
    testedPin: (bytes) => tested.size > 0 && tested.has(sha256(bytes)),
    ...RELEASE_SUPPORT,
  };
}

export const SUPPORTED_PINS = readPins(pins);
export const HOST_SUPPORT = hostSupport(CORE_VERSION, SUPPORTED_PINS);

/** Every directory admitted for execution must agree with the host's readers. */
export const directoryRelease = (directory: string): Promise<Release> =>
  readDirectory(directory, HOST_SUPPORT);
