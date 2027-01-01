import { borderDomain } from "@openconditions/border/descriptor";
import { camerasDomain } from "@openconditions/cameras/descriptor";
import { chargingDomain } from "@openconditions/charging/descriptor";
import { fuelDomain } from "@openconditions/fuel/descriptor";
import { hazardsDomain } from "@openconditions/hazards/descriptor";
import {
  type AuxiliaryDescriptor,
  decodersOf,
  type ReleaseManifest,
  type SlotDescriptor,
  slotAgreement,
  slotKey,
} from "@openconditions/importer-contract";
import { type DomainDescriptor, slotRegistry } from "@openconditions/ingest-framework/importer";
import { jcs } from "@openconditions/model";
import { parkingDomain } from "@openconditions/parking/descriptor";
import { roadsDomain } from "@openconditions/roads/descriptor";
import { vehiclesDomain } from "@openconditions/vehicles/descriptor";
import { weatherDomain } from "@openconditions/weather/descriptor";

/** The domains this service ingests, as data. */
export const DOMAINS: readonly DomainDescriptor[] = [
  roadsDomain,
  fuelDomain,
  parkingDomain,
  chargingDomain,
  camerasDomain,
  hazardsDomain,
  weatherDomain,
  vehiclesDomain,
  borderDomain,
];

/** Every slot of those domains by its key, such as `charging/irve`. */
export const SLOTS: ReadonlyMap<string, SlotDescriptor> = slotRegistry(DOMAINS);

/**
 * Why a release's readers of a slot are not what this service takes them for:
 * they were built against another description of it, such as of what it means that a
 * record is absent. Undefined where both have the same.
 */
export function slotMismatch(
  { sequence, slots }: Pick<ReleaseManifest, "sequence" | "slots">,
  slot: string,
): string | undefined {
  const described = jcs(slots[slot] ?? {});
  return described === jcs(slotAgreement(SLOTS.get(slot) as SlotDescriptor))
    ? undefined
    : `release ${sequence} was built against another description of ${slot} than this service has`;
}

/** Every auxiliary operation of those domains, with its key, such as `roads/osm-extract-ways`. */
export const AUXILIARY: ReadonlyMap<AuxiliaryDescriptor, string> = new Map(
  DOMAINS.flatMap(({ id, auxiliary = {} }) =>
    Object.values(auxiliary).map((operation) => [operation, slotKey(id, operation.id)] as const),
  ),
);

/**
 * A reader package: the slots it must decode, each with its modes and
 * reference decoders, and the auxiliary operations it must have.
 */
export interface FamilyDescriptor {
  /** The domain and the package: `charging/irve`. */
  family: string;
  domain: string;
  slots: ReadonlyMap<string, SlotDescriptor>;
  auxiliary: ReadonlyMap<string, AuxiliaryDescriptor>;
  /** Whether it is an executable of the `importers/` workspace. */
  native: boolean;
}

/**
 * The reader packages the descriptors call for, by family. A family whose
 * slots have nothing a host may invoke has no package.
 */
export function families(domains: readonly DomainDescriptor[] = DOMAINS): FamilyDescriptor[] {
  const found = new Map<
    string,
    {
      domain: string;
      slots: Map<string, SlotDescriptor>;
      auxiliary: Map<string, AuxiliaryDescriptor>;
    }
  >();
  const entryOf = (domain: string, name: string) => {
    const family = `${domain}/${name}`;
    const entry = found.get(family) ?? { domain, slots: new Map(), auxiliary: new Map() };
    found.set(family, entry);
    return entry;
  };
  for (const domain of domains) {
    for (const slot of Object.values(domain.slots)) {
      if (slot.modes.length === 0 && decodersOf(slot).length === 0) continue;
      entryOf(domain.id, slot.family).slots.set(slotKey(domain.id, slot.id), slot);
    }
    for (const operation of Object.values(domain.auxiliary ?? {})) {
      entryOf(domain.id, operation.family).auxiliary.set(
        slotKey(domain.id, operation.id),
        operation,
      );
    }
  }
  return [...found]
    .map(([family, entry]) => {
      const targets = new Set([...entry.slots.values()].map(({ target }) => target));
      if (targets.size > 1) throw new Error(`the slots of ${family} name different targets`);
      return { family, ...entry, native: targets.has("native") };
    })
    .sort((a, b) => a.family.localeCompare(b.family));
}
