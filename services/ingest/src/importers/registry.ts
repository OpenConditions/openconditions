import { borderDomain } from "@openconditions/border/descriptor";
import { camerasDomain } from "@openconditions/cameras/descriptor";
import { chargingDomain } from "@openconditions/charging/descriptor";
import { fuelDomain } from "@openconditions/fuel/descriptor";
import { hazardsDomain } from "@openconditions/hazards/descriptor";
import {
  type AuxiliaryDescriptor,
  auxiliaryAgreement,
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

import { ordinarySlot } from "./ordinary.js";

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

/** Every auxiliary operation of those domains, with its key, such as `roads/osm-extract-ways`. */
export const AUXILIARY: ReadonlyMap<AuxiliaryDescriptor, string> = new Map(
  DOMAINS.flatMap(({ id, auxiliary = {} }) =>
    Object.values(auxiliary).map((operation) => [operation, slotKey(id, operation.id)] as const),
  ),
);

const AUXILIARY_BY_KEY = new Map([...AUXILIARY].map(([operation, key]) => [key, operation]));

/** What a release says of itself that its readers are judged by. */
type Described = Pick<ReleaseManifest, "sequence" | "slots" | "auxiliary" | "artifacts">;

const builtAgainstAnother = (sequence: number, key: string) =>
  `release ${sequence} was built against another description of ${key} than this service has`;

/**
 * Why a release's readers of a slot are not what this service takes them for:
 * they were built against another description of it, such as of what it means that a
 * record is absent, or write a state this service could not check. Undefined
 * where it can run them.
 */
export function slotMismatch(
  {
    sequence,
    slots,
    artifacts,
    ordinary,
  }: Pick<ReleaseManifest, "sequence" | "slots" | "artifacts" | "ordinary">,
  key: string,
): string | undefined {
  const declared = ordinary.find((entry) => entry.slot === key);
  const slot =
    SLOTS.get(key) ?? (declared && ordinarySlot(DOMAINS, key, declared.products, slots[key]));
  if (!slot) return builtAgainstAnother(sequence, key);
  if (jcs(slots[key] ?? {}) !== jcs(slotAgreement(slot))) return builtAgainstAnother(sequence, key);
  if (!slot.state?.checked) return undefined;
  const written = artifacts.flatMap((artifact) =>
    artifact.slots.flatMap((served) => (served.slot === key ? (served.state?.version ?? []) : [])),
  );
  const unread = written.find((version) => !slot.state?.reads.includes(version));
  return unread === undefined
    ? undefined
    : `release ${sequence} writes the state of ${key} in version ${unread}, which this service cannot check`;
}

/** As {@link slotMismatch}, of the auxiliary operations a reader package has. */
export function auxiliaryMismatch(
  { sequence, auxiliary }: Pick<Described, "sequence" | "auxiliary">,
  served: readonly string[],
): string | undefined {
  const other = served.find((key) => {
    const operation = AUXILIARY_BY_KEY.get(key);
    const own = operation === undefined ? {} : auxiliaryAgreement(operation);
    return jcs(auxiliary[key] ?? {}) !== jcs(own);
  });
  return other === undefined ? undefined : builtAgainstAnother(sequence, other);
}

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
