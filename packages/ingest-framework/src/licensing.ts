import { type AttributionPolicy, type LicenseDescriptor, Licensing } from "@openconditions/model";
import { LICENSES, type LicenseInfo, licenseInfo } from "./catalog/licenses.js";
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

/** What aggregators write for a registered licence, beside its id and its page. */
const WRITTEN_AS: readonly (readonly [RegExp, string])[] = [
  [/^CC[- ]?0\b/i, "CC0-1.0"],
  [/^CC[- ]BY[- ]4\.0$/i, "CC-BY-4.0"],
  [/^CC[- ]BY[- ]SA[- ]4\.0$/i, "CC-BY-SA-4.0"],
  [/^Creative Commons (?:Attribution|Namensnennung)(?: -)? 4\.0 International$/i, "CC-BY-4.0"],
  [/^(?:dl-de\/by-2-0$|Datenlizenz Deutschland\s*[–-]\s*Namensnennung\b)/i, "DL-DE-BY-2.0"],
  [/^(?:dl-de\/zero-2-0$|Datenlizenz Deutschland\s*[–-]\s*Zero\b)/i, "DL-DE-ZERO-2.0"],
];

/** A licence's page without what its address may vary in: the scheme, a language, a last slash. */
const pageOf = (url: string) =>
  url
    .replace(/^https?:\/\/(?:www\.)?/i, "")
    .replace(/\/(?:deed|legalcode)(?:\.[\w-]+)?$/i, "")
    .replace(/\/+$/, "");

const BY_PAGE = new Map(LICENSES.map((license) => [pageOf(license.url), license]));

/**
 * The licence an aggregator writes beside one of its sources, where its data
 * may be passed on and used commercially under it: a registered one, named by
 * its id, by its page or in words known to mean it. Undefined for any other
 * text, whose records are not the aggregator's to give.
 */
export function reusableLicense(written: string | undefined): LicenseInfo | undefined {
  const text = (written ?? "")
    .trim()
    .replace(/^Licensed under /i, "")
    .replace(/ \(CC[- ]BY 4\.0\)$/i, "");
  const page = text.match(/https?:\/\/[^\s()]+/)?.[0];
  const id = WRITTEN_AS.find(([words]) => words.test(text))?.[1] ?? text;
  const license = licenseInfo(id) ?? (page === undefined ? undefined : BY_PAGE.get(pageOf(page)));
  return license?.redistribution === true && license.commercialUse === true ? license : undefined;
}
