import { borderDomain } from "@openconditions/border/descriptor";
import { camerasDomain } from "@openconditions/cameras/descriptor";
import { chargingDomain } from "@openconditions/charging/descriptor";
import { fuelDomain } from "@openconditions/fuel/descriptor";
import { hazardsDomain } from "@openconditions/hazards/descriptor";
import { decodersOf, type SlotDescriptor, slotKey } from "@openconditions/importer-contract";
import { type DomainDescriptor, slotRegistry } from "@openconditions/ingest-framework/importer";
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

/** A reader package: the slots it must decode, each with its modes and reference decoders. */
export interface FamilyDescriptor {
  /** The domain and the package: `charging/irve`. */
  family: string;
  domain: string;
  slots: ReadonlyMap<string, SlotDescriptor>;
  /** Whether it is an executable of the `importers/` workspace. */
  native: boolean;
}

/**
 * The reader packages the descriptors call for, by family. A family whose
 * slots have nothing a host may invoke has no package.
 */
export function families(domains: readonly DomainDescriptor[] = DOMAINS): FamilyDescriptor[] {
  const found = new Map<string, { domain: string; slots: Map<string, SlotDescriptor> }>();
  for (const domain of domains) {
    for (const slot of Object.values(domain.slots)) {
      if (slot.modes.length === 0 && decodersOf(slot).length === 0) continue;
      const family = `${domain.id}/${slot.family}`;
      const entry = found.get(family) ?? { domain: domain.id, slots: new Map() };
      found.set(family, entry);
      entry.slots.set(slotKey(domain.id, slot.id), slot);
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
