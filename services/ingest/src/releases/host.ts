import {
  coreVersionSchema,
  type ReleaseManifest,
  sha256Schema,
} from "@openconditions/importer-contract";
import { z } from "zod";
import service from "../../package.json" with { type: "json" };

/**
 * The version of Core's importer host, by which a release says what it was tested
 * with. It stands for {@link EXECUTION} and the database schema as well:
 * `core-versions.json` holds both for each version, and a change to either takes a new one.
 */
export const CORE_VERSION: string = service.version;

/** The rules admitted work runs by. Changing them retires the work that was admitted before. */
export const EXECUTION = "x1";

/** One Core line is supported. A claim for a second line needs its own qualification job first. */
export function assertMatrix({ testedHosts }: Pick<ReleaseManifest, "testedHosts">): void {
  if (testedHosts.length !== 1 || testedHosts[0] !== CORE_VERSION)
    throw new Error(`qualification covers only Core ${CORE_VERSION}`);
}

const pin = z.strictObject({
  core: coreVersionSchema,
  sequence: z.int().positive().max(999999999),
  digest: sha256Schema,
});
export type SupportedPin = z.infer<typeof pin>;

/** A patch change must take a fresh decision on every pin. CI exercises exactly these entries. */
export function readPins(input: unknown): SupportedPin[] {
  const pins = z.array(pin).parse(input);
  for (const { core } of pins) assertMatrix({ testedHosts: [core] });
  if (
    new Set(pins.map((p) => p.sequence)).size !== pins.length ||
    new Set(pins.map((p) => p.digest)).size !== pins.length
  )
    throw new Error("duplicate supported importer pin");
  return pins;
}
