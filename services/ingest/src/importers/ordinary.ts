import { isDeepStrictEqual } from "node:util";
import {
  type ReleaseManifest,
  type SlotDescriptor,
  slotAgreement,
  sourceFormatsOf,
} from "@openconditions/importer-contract";
import { type DomainDescriptor, InvalidCatalog } from "@openconditions/ingest-framework";
import { jcs } from "@openconditions/model";

/**
 * A main snapshot, optionally with whole live states and offers. Only this shape may serve as a template:
 * in particular a new descriptor field, even one omitted from slotAgreement,
 * needs a host decision before it can travel.
 */
export function ordinary(slot: SlotDescriptor): boolean {
  const { id, family, products, kind, produces } = slot;
  const status = slot.modes.includes("status");
  return isDeepStrictEqual(slot, {
    id,
    family,
    products,
    kind,
    ...(slot.lane === "large" ? { lane: "large" } : {}),
    ...(produces ? { produces } : {}),
    ...(slot.facts ? { facts: { cadenceSec: "required" } } : {}),
    // A table has no end mark, which only has the host doubt more of its answers.
    ...(slot.completeness ? { completeness: { end: "unmarked" } } : {}),
    modes: status ? ["full", "status"] : ["full"],
    roles: {
      main: { required: true },
      ...(status ? { status: { required: false, status: true, states: "whole" } } : {}),
      ...(slot.roles["tariffs"] ? { tariffs: { required: false, offers: true } } : {}),
    },
  });
}

/** The build derives the portable declarations from the same descriptors as the catalogue. */
export function ordinaryDeclarations(
  artifacts: ReleaseManifest["artifacts"],
  slots: ReadonlyMap<string, SlotDescriptor>,
): ReleaseManifest["ordinary"] {
  return artifacts.flatMap(({ family, target, slots: served, auxiliary }) => {
    const slot = slots.get(family);
    if (
      !slot ||
      target !== "node" ||
      auxiliary ||
      served.length !== 1 ||
      served[0]?.slot !== family ||
      !ordinary(slot)
    )
      return [];
    return [{ slot: family, products: [...slot.products] }];
  });
}

/**
 * Construct the descriptor from trusted data. The signed agreement is a
 * comparison, never a source of roles, limits, labels, effects or commands.
 * No compiled slot, family, decoder, alias or auxiliary operation is replaced.
 */
export function ordinarySlot(
  domains: readonly DomainDescriptor[],
  key: string,
  products: readonly string[],
  agreement: ReleaseManifest["slots"][string] | undefined,
): SlotDescriptor {
  const [name, id] = key.split("/") as [string, string];
  const domain = domains.find((d) => d.id === name);
  if (!domain || !agreement) throw new InvalidCatalog(`no host description for ${key}`);
  const compiled = Object.hasOwn(domain.slots, id) ? domain.slots[id] : undefined;
  const slots = Object.values(domain.slots);
  const conflict =
    slots.some((s) => s.id !== id && (s.family === id || sourceFormatsOf(s).has(id))) ||
    Object.values(domain.auxiliary ?? {}).some((op) => op.id === id || op.family === id);
  if (!conflict) {
    let match: SlotDescriptor | undefined;
    for (const template of compiled ? [compiled] : slots) {
      if (!ordinary(template) || !products.every((product) => template.products.includes(product)))
        continue;
      const slot = { ...template, id, family: id, products };
      if (compiled && !isDeepStrictEqual(compiled, slot)) continue;
      if (jcs(slotAgreement(slot)) !== jcs(agreement)) continue;
      if (compiled) return compiled;
      // The agreement omits the host's lane. When matching profiles differ
      // only in size, reserve the larger one before the first download.
      if (slot.lane === "large") return slot;
      match ??= slot;
    }
    if (match) return match;
  }
  throw new InvalidCatalog(`${key} is not an ordinary format supported by this host`);
}
