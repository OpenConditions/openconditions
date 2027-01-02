import type { DomainDescriptor } from "@openconditions/ingest-framework";

type Domains = typeof import("../../domains.js");

/** The hoisted module mock must defer reading the suite's domain until dispatch. */
export function withFuelDomain(original: Domains, fuel: () => DomainDescriptor): Domains {
  return {
    ...original,
    domainOf: (feed) => (feed.domain === "fuel" ? fuel() : original.domainOf(feed)),
    slotOf: (feed) => (feed.domain === "fuel" ? fuel().slots[feed.format]! : original.slotOf(feed)),
  };
}
