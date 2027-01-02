import {
  type AttributionPolicy,
  type LicenseDescriptor,
  Licensing,
  sourceRecordId,
} from "@openconditions/model";
import { DCAT_AP_DE_LICENSES } from "./catalog/dcat-ap-de.js";
import { LICENSES, type LicenseInfo, licenseInfo } from "./catalog/licenses.js";
import type { ResourceTerms } from "./catalog/terms.js";
import type { ParseOutput } from "./parse-output.js";
import { reviewedAttributionPolicy } from "./reviewed-attribution-policies.js";
import { recordSkipped } from "./skips.js";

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

/** What aggregators write for a registered licence, beside its id, its name, its page and its DCAT-AP.de code. */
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
  [/^Licence Ouverte(?: \/ Open Licence)? (?:version )?1\.0$/i, "LicenseRef-Licence-Ouverte-1.0"],
  [/^Licence Ouverte(?: \/ Open Licence)? (?:version )?2\.0$/i, "etalab-2.0"],
  // Whole statements of Open Charge Map's providers, each word for word: in another
  // sentence the same licence may be that of a part, or of something else.
  [/^CC0 by data sharing agreement$/i, "CC0-1.0"],
  [
    /^NOBIL by Enova is licensed under a Creative Commons Attribution 4\.0 International \(CC BY 4\.0\) License\.$/,
    "CC-BY-4.0",
  ],
  [/^Provided by Bundesnetzagentur\.de under the CC-BY 4\.0 license$/, "CC-BY-4.0"],
  [
    /^Contains public sector information licensed under the Open Government Licence v2\.0\.?$/,
    "OGL-UK-2.0",
  ],
  [
    /^Contains public sector information licensed under the Open Government Licence v3\.0\.?$/,
    "OGL-UK-3.0",
  ],
  // The laboratory went by this name until it became NLR, and its terms say the same.
  [
    /^This data is provided by the National Renewable Energy Laboratory \("NREL"\), which is operated by the Alliance for Sustainable Energy, LLC \("Alliance"\), for the U\.S\. Department of Energy \("DOE"\), and may be used for any purpose whatsoever\.$/,
    "LicenseRef-NLR-Developer-Network-Terms",
  ],
];

/** Words, in a text or an address, that keep commercial use or changed copies from whoever receives the data. */
const RESTRICTING =
  /\bby\W(?:sa\W)?(?:nc|nd)\b|non\W?commercial|not for commercial|no\W?deriv|nicht\W?kommerziell|keine\W?bearbeitung/i;

/** A licence's page without what its address may vary in: the scheme, a language, a last slash. */
function pageOf(url: string): string {
  const page = url
    .replace(/^https?:\/\/(?:www\.)?/i, "")
    .replace(/\/(?:deed|legalcode)(?:\.[\w-]+)?$/i, "");
  let end = page.length;
  while (page[end - 1] === "/") end--;
  return page.slice(0, end);
}

const BY_PAGE = new Map(LICENSES.map((license) => [pageOf(license.url), license]));
const BY_NAME = new Map(LICENSES.map((license) => [license.name.toLowerCase(), license]));

/** What one name of a licence, a text or a page, says of it; undefined where it settles none. */
function namedLicense(name: string): LicenseInfo | "restricted" | undefined {
  const text = name
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^Licensed under /i, "")
    .replace(/ \(CC[- ]BY 4\.0\)$/i, "");
  if (RESTRICTING.test(text)) return "restricted";
  const page = pageOf(text.match(/https?:\/\/[^\s()]+/)?.[0] ?? text);
  const coded = DCAT_AP_DE_LICENSES.get(
    page.replace(/^dcat-ap\.de\/def\/licenses\//i, "").toLowerCase(),
  );
  if (coded === "restricted") return coded;
  const id = coded ?? WRITTEN_AS.find(([words]) => words.test(text))?.[1] ?? text;
  const license = licenseInfo(id) ?? BY_PAGE.get(page) ?? BY_NAME.get(text.toLowerCase());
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

/**
 * {@link licenseStanding} of a source as an aggregator lists it, with the
 * value its licence field holds. `null` or an empty text names no licence. A
 * source listed without the field, or with anything else in it, does not say
 * whether it has one, so nobody knows what it allows.
 */
export function listedLicense(stated: unknown, page?: string): LicenseStanding {
  const named = typeof stated === "string";
  const standing = licenseStanding(named ? stated : undefined, page);
  return named || stated === null || standing === "restricted" ? standing : "unknown";
}

/** The licence an aggregator states, where its data may be passed on and used commercially under it. */
export function reusableLicense(written: string | undefined): LicenseInfo | undefined {
  const standing = licenseStanding(written);
  return typeof standing === "object" ? standing : undefined;
}

/**
 * How long a stored record stays once its source states a licence nobody
 * knows: time for someone to read it and for the registry to learn it. What
 * was taken under the earlier licence was granted under that one, and nothing
 * that came since is published.
 */
const UNKNOWN_LICENSE_GRACE_SEC = 14 * 86_400;

/** The first `length` characters of a publisher's text. */
const cut = (text: string, length: number) => [...text].slice(0, length).join("");

/** The sources of an aggregator whose records one decode leaves out for their licence. */
export class UnlicensedSources {
  readonly #feedId: string;
  readonly #stated = new Map<string, string | undefined>();
  readonly #sites: string[] = [];
  readonly #unread: string[] = [];

  constructor(feedId: string) {
    this.#feedId = feedId;
  }

  /**
   * Leaves out a record of `source`, which states `license`. A site is given
   * with the `featureId` it is stored under. Its live state ends, and the site
   * too where the licence is restricted. Where nobody knows the licence, the
   * site stays for the time above.
   */
  leaveOut(
    standing: Exclude<LicenseStanding, LicenseInfo>,
    source: string,
    license: string | undefined,
    featureId?: string,
  ): void {
    recordSkipped(this.#feedId, "unlicensed");
    this.#stated.set(source, license);
    if (featureId === undefined) return;
    this.#sites.push(featureId);
    if (standing === "unknown") this.#unread.push(featureId);
  }

  /**
   * Leaves out a record of a source the aggregator's list does not name, or of
   * one the record does not name itself, as {@link leaveOut} does under a
   * licence nobody knows: the source may have terms of its own, and the next
   * list may state them.
   */
  leaveOutUnlisted(source: string | undefined, featureId?: string): void {
    this.leaveOut("unknown", source ?? "no source named", "not in the source list", featureId);
  }

  /** States them in the output of a decode that holds every site its feed has. */
  stateIn(out: ParseOutput): void {
    out.unlicensed = {
      sources: [...this.#stated]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .slice(0, 256)
        .map(([source, license]) => ({
          source: cut(source, 128),
          ...(license === undefined ? {} : { license: cut(license, 256) }),
        })),
      sites: this.#sites,
    };
    if (this.#unread.length === 0) return;
    out.publication = {
      featuresComplete: true,
      offersComplete: true,
      statesComplete: true,
      stated: {
        idPrefixes: [sourceRecordId("feature", this.#feedId, "")],
        unlicensed: this.#unread,
        graceSec: UNKNOWN_LICENSE_GRACE_SEC,
      },
    };
  }
}
