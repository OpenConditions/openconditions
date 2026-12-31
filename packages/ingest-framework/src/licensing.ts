import { type AttributionPolicy, type LicenseDescriptor, Licensing } from "@openconditions/model";
import { licenseInfo } from "./catalog/licenses.js";
import type { ResourceTerms } from "./catalog/terms.js";
import { reviewedAttributionPolicy } from "./reviewed-attribution-policies.js";

interface CreditedSource {
  id: string;
  name?: string;
  license: string;
  licenseUrl?: string;
  terms?: { notice?: string };
  attributionPolicy?: unknown;
}

function descriptorOf({ license, licenseUrl }: CreditedSource): LicenseDescriptor {
  const info = licenseInfo(license);
  const url = licenseUrl ?? info?.url;
  const link = url ? { url } : {};
  if (license === "NOASSERTION" || !info) return { kind: "unknown", raw: license, ...link };
  return license.startsWith("LicenseRef-")
    ? {
        kind: "custom",
        namespace: "openconditions:licences",
        id: info.id,
        name: info.name,
        ...link,
      }
    : { kind: "spdx", expression: info.id, ...link };
}

function bindingOf(source: CreditedSource): Licensing["bindings"][number] {
  const attribution = (source.attributionPolicy ?? reviewedAttributionPolicy(source.license)) as
    | AttributionPolicy
    | undefined;
  return {
    scope: "data",
    subject: source.name ?? source.id,
    license: descriptorOf(source),
    ...(attribution ? { attribution } : {}),
    ...(source.terms?.notice ? { notice: source.terms.notice } : {}),
  };
}

/**
 * Capture reviewed source metadata before storage; custom definitions are
 * self-contained. A resource under its own licence or notice is credited beside
 * the feed, whether or not a record happens to use it.
 */
export function captureLicensing(
  source: CreditedSource & {
    endpoints?: Readonly<Record<string, { terms?: ResourceTerms | undefined }>>;
  },
): Licensing {
  const resources = Object.entries(source.endpoints ?? {}).flatMap(([role, { terms }]) =>
    terms?.license === undefined && terms?.notice === undefined
      ? []
      : [
          {
            id: source.id,
            name: `${source.name ?? source.id} (${role})`,
            license: terms.license ?? source.license,
            ...(terms.license === undefined && source.licenseUrl
              ? { licenseUrl: source.licenseUrl }
              : {}),
            terms,
          },
        ],
  );
  const declarations = [source, ...resources.filter(({ terms }) => terms.license !== undefined)];
  return Licensing.parse({
    version: 1,
    declarations: declarations.map(({ license, licenseUrl }: CreditedSource) => ({
      text: license,
      ...(licenseUrl ? { url: licenseUrl } : {}),
    })),
    bindings: [source, ...resources].map(bindingOf),
  });
}
