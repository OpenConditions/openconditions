import { type AttributionPolicy, type LicenseDescriptor, Licensing } from "@openconditions/model";
import { DCAT_AP_DE_LICENSES } from "./catalog/dcat-ap-de.js";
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

/** What aggregators write for a registered licence, beside its id, its page and its DCAT-AP.de code. */
const WRITTEN_AS: readonly (readonly [RegExp, string])[] = [
  [/^CC[- ]?0(?:[- ]1\.0(?: Universal)?)?$/i, "CC0-1.0"],
  [/^CC[- ]BY[- ]4\.0$/i, "CC-BY-4.0"],
  [/^CC[- ]BY[- ]SA[- ]4\.0$/i, "CC-BY-SA-4.0"],
  [/^Creative Commons (?:Attribution|Namensnennung)(?: -)? 4\.0 International$/i, "CC-BY-4.0"],
  [
    /^dl-de\/by-1-0$|^Datenlizenz Deutschland\W+Namensnennung\W+(?:Version )?1\.0$/i,
    "LicenseRef-DL-DE-BY-1.0",
  ],
  [
    /^dl-de\/by-2-0$|^Datenlizenz Deutschland\W+Namensnennung\W+(?:Version )?2\.0$/i,
    "DL-DE-BY-2.0",
  ],
  [/^dl-de\/zero-2-0$|^Datenlizenz Deutschland\W+Zero\W+(?:Version )?2\.0$/i, "DL-DE-ZERO-2.0"],
];

/** Words, in a text or an address, that keep commercial use or changed copies from whoever receives the data. */
const RESTRICTING =
  /\bby\W(?:sa\W)?(?:nc|nd)\b|non\W?commercial|not for commercial|no\W?deriv|nicht\W?kommerziell|keine\W?bearbeitung/i;

/** A licence's page without what its address may vary in: the scheme, a language, a last slash. */
const pageOf = (url: string) =>
  url
    .replace(/^https?:\/\/(?:www\.)?/i, "")
    .replace(/\/(?:deed|legalcode)(?:\.[\w-]+)?$/i, "")
    .replace(/\/+$/, "");

const BY_PAGE = new Map(LICENSES.map((license) => [pageOf(license.url), license]));

/** What one name of a licence, a text or a page, says of it; undefined where it settles none. */
function namedLicense(name: string): LicenseInfo | "restricted" | undefined {
  const text = name
    .trim()
    .replace(/^Licensed under /i, "")
    .replace(/ \(CC[- ]BY 4\.0\)$/i, "");
  if (RESTRICTING.test(text)) return "restricted";
  const page = pageOf(text.match(/https?:\/\/[^\s()]+/)?.[0] ?? text);
  const coded = DCAT_AP_DE_LICENSES.get(
    page.replace(/^dcat-ap\.de\/def\/licenses\//i, "").toLowerCase(),
  );
  if (coded === "restricted") return coded;
  const id = coded ?? WRITTEN_AS.find(([words]) => words.test(text))?.[1] ?? text;
  const license = licenseInfo(id) ?? BY_PAGE.get(page);
  if (license === undefined) return undefined;
  if (license.redistribution === false || license.commercialUse === false) return "restricted";
  return license.redistribution && license.commercialUse ? license : undefined;
}

/**
 * What a licence stated beside a record makes of it: the registered licence
 * the record may be passed on and used commercially under, `none` where none
 * is stated, `restricted` where the one stated keeps either from others, and
 * `unknown` where nobody can tell what it allows.
 */
export type LicenseStanding = LicenseInfo | "none" | "restricted" | "unknown";

/**
 * Reads the licence an aggregator states for one of its sources: its text,
 * and the page beside it. A restriction in either holds, either settles what
 * the other leaves open, and two that name different licences settle nothing.
 * A page alone is a licence only where it is one's own, for it may be any
 * address the source is to be credited with.
 */
export function licenseStanding(written: string | undefined, page?: string): LicenseStanding {
  const text = written?.trim() || undefined;
  const named = [text, page].flatMap((name) => (name === undefined ? [] : [namedLicense(name)]));
  if (named.includes("restricted")) return "restricted";
  const [license, other] = named.filter((known) => typeof known === "object");
  if (license === undefined) return text === undefined ? "none" : "unknown";
  return other === undefined || other.id === license.id ? license : "unknown";
}

/** The licence an aggregator states, where its data may be passed on and used commercially under it. */
export function reusableLicense(written: string | undefined): LicenseInfo | undefined {
  const standing = licenseStanding(written);
  return typeof standing === "object" ? standing : undefined;
}
