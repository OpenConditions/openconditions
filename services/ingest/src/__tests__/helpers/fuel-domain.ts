import type { IngestDomain } from "@openconditions/ingest-framework";

type Domains = typeof import("../../domains.js");

/** The hoisted module mock must defer reading the suite's domain until dispatch. */
export function withFuelDomain(original: Domains, fuel: () => IngestDomain): Domains {
  return {
    ...original,
    // Source format validation reads the registry, while parsing uses the
    // dispatch helpers. Both must see the same declarations.
    get INGEST_DOMAINS() {
      return original.INGEST_DOMAINS.map((domain) => (domain.id === "fuel" ? fuel() : domain));
    },
    domainOf: (feed) => (feed.domain === "fuel" ? fuel() : original.domainOf(feed)),
    formatOf: (feed) =>
      feed.domain === "fuel" ? fuel().formats[feed.format]! : original.formatOf(feed),
  };
}
