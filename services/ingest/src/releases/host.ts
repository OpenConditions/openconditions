import {
  type HostPair,
  hostKey,
  hostPairSchema,
  type ReleaseManifest,
  sha256Schema,
} from "@openconditions/importer-contract";
import { z } from "zod";
import journal from "../../../../packages/core/drizzle/meta/_journal.json" with { type: "json" };
import service from "../../package.json" with { type: "json" };

const latest = journal.entries.at(-1);
if (!latest) throw new Error("the importer host has no database revision");

/** The ingest package versions Core's importer host. Changing execution retires admitted work. */
export const HOST_PAIR: HostPair = {
  core: service.version,
  execution: "x1",
  schema: latest.when,
};

/** One Core line is supported. A claim for a second line needs its own qualification job first. */
export function assertMatrix({ testedHosts }: Pick<ReleaseManifest, "testedHosts">): void {
  if (testedHosts.length !== 1 || !testedHosts.some((pair) => hostKey(pair) === hostKey(HOST_PAIR)))
    throw new Error(`qualification covers only ${hostKey(HOST_PAIR)}`);
}

const pin = z.strictObject({
  pair: hostPairSchema,
  sequence: z.int().positive().max(999999999),
  digest: sha256Schema,
});
export type SupportedPin = z.infer<typeof pin>;

/** A patch change must take a fresh decision on every pin. CI exercises exactly these entries. */
export function readPins(input: unknown): SupportedPin[] {
  const pins = z.array(pin).parse(input);
  for (const { pair } of pins) assertMatrix({ testedHosts: [pair] });
  if (
    new Set(pins.map((p) => p.sequence)).size !== pins.length ||
    new Set(pins.map((p) => p.digest)).size !== pins.length
  )
    throw new Error("duplicate supported importer pin");
  return pins;
}
