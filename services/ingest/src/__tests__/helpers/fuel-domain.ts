import type { IngestDomain } from "@openconditions/ingest-framework";

type Domains = typeof import("../../domains.js");

/** The hoisted module mock must defer reading the suite's domain until dispatch. */
export function withFuelDomain(original: Domains, fuel: () => IngestDomain): Domains {
  return {
    ...original,
    domainOf: (feed) => (feed.domain === "fuel" ? fuel() : original.domainOf(feed)),
    formatOf: (feed) =>
      feed.domain === "fuel" ? fuel().formats[feed.format]! : original.formatOf(feed),
  };
}
