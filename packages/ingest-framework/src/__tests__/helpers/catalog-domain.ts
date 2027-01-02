import { fileURLToPath } from "node:url";
import type { SlotDescriptor } from "@openconditions/importer-contract";
import { defineDomain, type IngestDomain, withResolvers } from "../../catalog/domain.js";
import type { CatalogResolver } from "../../catalog/resolvers.js";
import { feedBaseShape } from "../../catalog/schema.js";

const datex2 = (products: string[]): SlotDescriptor => ({
  id: "datex2",
  family: "datex2",
  kind: "situations",
  products,
  modes: ["full"],
  roles: {
    main: { required: true },
    sites: { required: false, decoders: ["datex2-sites"] },
  },
});

/** A roads-shaped domain for catalogue tests: three products, one format. */
export function testDomainWith(resolvers: readonly CatalogResolver[] = []): IngestDomain {
  return withResolvers(
    defineDomain({
      id: "roads",
      products: ["events", "conditions", "flow"],
      feedShape: feedBaseShape,
      slots: [datex2(["events", "flow"])],
    }),
    resolvers,
  );
}

export const testDomain = testDomainWith();

/** A second domain, to show ids are unique across domains. */
export const otherDomain = defineDomain({
  id: "other",
  products: ["events"],
  feedShape: feedBaseShape,
  slots: [datex2(["events"])],
});

/** A fixture tree under `__tests__/fixtures/catalog/`. */
export function fixture(name: string): string {
  return fileURLToPath(new URL(`../fixtures/catalog/${name}`, import.meta.url));
}
