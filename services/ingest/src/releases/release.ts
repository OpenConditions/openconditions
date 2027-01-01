import { type HostPair, type HostSupport, hostKey } from "@openconditions/importer-contract";
import pins from "../../importer-pins.json" with { type: "json" };
import { readerMismatch } from "../importers/registry.js";
import { RELEASE_SUPPORT, type Release, readDirectory, sha256 } from "./content.js";
import { HOST_PAIR, readPins } from "./host.js";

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
  pair: HostPair,
  qualified: readonly { pair: HostPair; digest: string }[],
): HostSupport {
  const tested = new Set(
    qualified.filter((pin) => hostKey(pin.pair) === hostKey(pair)).map((pin) => pin.digest),
  );
  return {
    pair,
    readerMismatch,
    testedPin: (bytes) => tested.size > 0 && tested.has(sha256(bytes)),
    ...RELEASE_SUPPORT,
  };
}

export const SUPPORTED_PINS = readPins(pins);
export const HOST_SUPPORT = hostSupport(HOST_PAIR, SUPPORTED_PINS);

/** Every directory admitted for execution must agree with the host's readers. */
export const directoryRelease = (directory: string): Promise<Release> =>
  readDirectory(directory, HOST_SUPPORT);
