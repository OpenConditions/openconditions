import { createHash } from "node:crypto";
import { plannedBy, plannedUrls } from "@openconditions/importer-contract";
import {
  type Catalog,
  type CatalogFeed,
  type FeedEndpoint,
  feedCredentialNames,
  listingRoles,
} from "@openconditions/ingest-framework";
import { slotOf } from "../domains.js";
import type { AccountChanges } from "./execution.js";

/**
 * What an operator reviews before a feed may contact its publisher, and the
 * fingerprint that binds the review to it. The description holds what a
 * decision rests on: the terms, what is asked for and where, what is sent and
 * which credentials go along. A catalogue edit that leaves those alone (a
 * review date, a cadence, a parser, wording) keeps the fingerprint. An unclear
 * case, such as a changed path, counts as a change.
 */

/** The version of the description below: raising it makes every feed be reviewed again. */
export const REVIEW_VERSION = "r1";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json | undefined };
export type ReviewDescription = { [key: string]: Json | undefined };

/** Headers that negotiate the answer or name this software, not what is asked for. */
const COSMETIC_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "content-type",
  "digitraffic-user",
  "user-agent",
]);

/** A request template without what only pages through the same resource, its query in name order. */
function resourceUrl(template: string, endpoint: FeedEndpoint): string {
  const cut = template.indexOf("?");
  if (cut < 0) return template;
  const { pagination } = endpoint;
  const paging = new Set(
    pagination === undefined
      ? []
      : "skipParam" in pagination
        ? [pagination.skipParam]
        : "param" in pagination
          ? [pagination.param]
          : [],
  );
  const query = template
    .slice(cut + 1)
    .split("&")
    .filter((pair) => !paging.has(pair.split("=")[0] ?? ""))
    .sort();
  return query.length > 0 ? `${template.slice(0, cut)}?${query.join("&")}` : template.slice(0, cut);
}

const present = (value: Json | undefined): value is Json => value !== undefined;
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

function resourceOf(endpoint: FeedEndpoint, searched: boolean): Json {
  const headers = Object.fromEntries(
    Object.entries(endpoint.headers ?? {})
      .map(([name, value]) => [name.toLowerCase(), value] as const)
      .filter(([name]) => !COSMETIC_HEADERS.has(name)),
  );
  const { each, follow, reference } = endpoint;
  return {
    use: endpoint.decoder === undefined ? "data" : "reference data",
    method: endpoint.method ?? "GET",
    from: reference
      ? [`${reference.kind} offer ${reference.offerId} file ${reference.fileNamePrefix}`]
      : sorted(
          (endpoint.urls ?? (endpoint.url ? [endpoint.url] : [])).map((url) =>
            resourceUrl(url, endpoint),
          ),
        ),
    body: endpoint.body,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    perValueOf: endpoint.expand,
    // Where the address of a further request is read from an answer.
    searchedForLinks: searched || undefined,
    follows: follow ? (follow.path ?? follow.pattern) : undefined,
    perItemOf: each
      ? {
          role: each.role,
          links: each.links ? [...each.links] : undefined,
          records: each.records,
          field: each.field,
          pattern: each.pattern,
        }
      : undefined,
    impersonatesBrowser: endpoint.impersonate || undefined,
    maxAgeSec: endpoint.maxPayloadAgeSec,
    // Its own statement and licence; what they do to the feed's rights shows in the terms.
    terms: endpoint.terms ? ({ ...endpoint.terms, reviewedAt: undefined } as Json) : undefined,
  };
}

/** A setting names the destinations in fallback order. Never expand an account credential. */
function addresses(feed: CatalogFeed, ref: string): string[] {
  return (feed.resolvedSettings?.[ref] ?? feed.sharedFields?.[ref]?.default ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
}

/** Only public parts of base URL settings belong in logs, the API and saved reviews. */
function shownAddress(value: string): string {
  const url = URL.parse(value);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return "(invalid address)";
  return url.origin + url.pathname;
}

/** The URLs the service asks for a feed that none of its endpoints names. */
function otherRequests(feed: CatalogFeed): string[] {
  const slot = slotOf(feed);
  return [...(slot.alsoRequests ?? []), ...(plannedBy(slot, feed) ? plannedUrls(slot) : [])];
}

/** The hosts the feed contacts, including any override for a shared service. */
function destinationsOf(feed: CatalogFeed): string[] {
  const urls = Object.values(feed.endpoints).flatMap((endpoint) => {
    if (endpoint.reference) return [endpoint.reference.kind];
    // A per-item address is the listing's, filled in at fetch time.
    const written = endpoint.urls ?? (endpoint.url ? [endpoint.url] : []);
    if (endpoint.expand && feed.settingRefs?.includes(endpoint.expand))
      return addresses(feed, endpoint.expand).map(shownAddress);
    return written.filter((url) => url !== "{item}");
  });
  const auth = feed.auth;
  if (auth && "tokenUrl" in auth) urls.push(auth.tokenUrl);
  return sorted(
    [...urls, ...otherRequests(feed)].map(
      (url) =>
        /^[a-z]+:\/\/(?:[^/?#@]*@)?([^/?#]+)/i.exec(url.trim())?.[1]?.toLowerCase() ?? url.trim(),
    ),
  );
}

function termsOf(feed: CatalogFeed): { [key: string]: Json | undefined } {
  return {
    licence: feed.license,
    licenceUrl: feed.licenseUrl,
    termsUrl: feed.terms?.url,
    revision: feed.terms?.revision,
    notice: feed.terms?.notice,
    attributionPolicy: feed.attributionPolicy as Json | undefined,
    rights: { ...feed.rights },
    permissions: { ...feed.permissions },
    restricted: feed.restricted,
    keepsRawFiles: feed.rawRetention !== "none",
    federatesExtras: feed.extrasFederate || undefined,
  };
}

/** What the catalogue states of `feed` that an operator's decision rests on, without a secret. */
export function reviewDescription(
  feed: CatalogFeed,
  catalog: Pick<Catalog, "sources">,
  accountChanges: AccountChanges = {},
): ReviewDescription {
  const parent = feed.parentSourceId
    ? catalog.sources.find((source) => source.id === feed.parentSourceId)
    : undefined;
  const searched = listingRoles(feed);
  const { auth } = feed;
  return {
    source: {
      domain: feed.domain,
      operator: feed.operator,
      product: feed.product,
      format: feed.format,
    },
    terms: termsOf(feed),
    access: {
      mode: feed.accessMode ?? "bulk",
      // The cell and the area decide how closely a reader's interest is disclosed, and whose.
      sendsReaderArea: feed.onDemand
        ? { cellDegrees: feed.onDemand.cellDeg, within: feed.coverage.bbox }
        : undefined,
      requestLimits: feed.requestLimits ? { ...feed.requestLimits } : undefined,
    },
    destinations: destinationsOf(feed),
    resources: Object.fromEntries(
      Object.entries(feed.endpoints).map(([role, endpoint]) => [
        role,
        resourceOf(endpoint, searched.has(role)),
      ]),
    ),
    alsoRequests: otherRequests(feed).length > 0 ? otherRequests(feed) : undefined,
    credentials: {
      auth: auth && auth.kind !== "none" ? ({ ...auth } as Json) : undefined,
      names: feedCredentialNames(feed)
        .map(({ ref, name, optional, setting }) => ({
          name,
          optional: optional || undefined,
          addresses: setting ? addresses(feed, ref) : undefined,
        }))
        .sort((a, b) => (a.name < b.name ? -1 : 1)),
      // Another account at the provider may come with other terms than the one reviewed.
      accountChanges: Object.keys(accountChanges).length > 0 ? { ...accountChanges } : undefined,
    },
    catalogue: feed.catalog
      ? { resolver: feed.catalog.resolver, filter: feed.catalog.filter as Json | undefined }
      : undefined,
    parent: parent
      ? {
          id: parent.id,
          registry: parent.endpoints["main"]?.url,
          resolver: parent.catalog?.resolver,
          ...termsOf(parent),
        }
      : undefined,
  };
}

/** JSON with object keys in code-unit order and absent values left out, so equal content is equal text. */
function canonicalJson(value: Json | undefined): string {
  if (Array.isArray(value)) return `[${value.filter(present).map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The digest of a feed's description, including the configured destinations. A checked-in
 * list of them is a review an unattended installation can present; see
 * {@link fingerprintOf}.
 */
export function descriptionDigest(description: ReviewDescription): string {
  return sha256(canonicalJson(description));
}

/** Binds a description's digest to one feed of one instance. */
export function fingerprintOf(instanceId: string, feedId: string, digest: string): string {
  const bound = sha256([REVIEW_VERSION, instanceId, feedId, digest].join("\n"));
  return `${REVIEW_VERSION}.${bound.slice(0, 20)}`;
}

/** The review an operator configures: the fingerprint with the feed's approval epoch in it. */
export function reviewOf(epoch: number, fingerprint: string): string {
  const [version, hash] = fingerprint.split(".");
  return `${version}.${epoch}.${hash}`;
}

/** Names whose literal value in an address an operator's own catalogue may mean as a secret. */
const SECRET_NAME = /key|token|secret|pass|auth|sig|credential|account|user/i;

/** A written address with literal secrets masked; a `${field}` placeholder says nothing secret. */
function shownText(text: string): string {
  if (!/^https?:\/\//i.test(text)) return text;
  return text
    .replace(/^(https?:\/\/)[^/?#@]*@/i, "$1***@")
    .replace(/([?&])([^=&#]+)=([^&#]*)/g, (match, sep: string, name: string, value: string) =>
      SECRET_NAME.test(name) && value !== "" && !value.includes("{") ? `${sep}${name}=***` : match,
    );
}

/** A description as it may be stored and shown: literal secrets in addresses and headers masked. */
export function shownDescription(description: ReviewDescription): ReviewDescription {
  const show = (value: Json | undefined, header = false): Json | undefined => {
    if (typeof value === "string") {
      return header && !value.includes("${") ? "***" : shownText(value);
    }
    if (Array.isArray(value)) return value.map((item) => show(item) as Json);
    if (value !== null && typeof value === "object") {
      const shown: ReviewDescription = Object.create(null);
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined) continue;
        if (key === "addresses" && Array.isArray(item)) {
          shown[key] = item.map((address) => shownAddress(String(address)));
        } else if (key === "headers" && item !== null && typeof item === "object") {
          shown[key] = Object.fromEntries(
            Object.entries(item).map(([name, text]) => [
              name,
              show(text as Json, SECRET_NAME.test(name)),
            ]),
          );
        } else shown[key] = show(item);
      }
      return shown;
    }
    return value;
  };
  return show(description) as ReviewDescription;
}

export interface ReviewChange {
  /** The part of the description, as `terms.licence`. */
  field: string;
  was?: Json;
  now?: Json;
}

/** The parts of a description that differ from the last one accepted, both as shown. */
export function reviewChanges(was: ReviewDescription, now: ReviewDescription): ReviewChange[] {
  const flat = (value: Json | undefined, path: string, into: Map<string, Json>) => {
    if (value === undefined) return into;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, item] of Object.entries(value)) {
        flat(item, path === "" ? key : `${path}.${key}`, into);
      }
    } else into.set(path, value);
    return into;
  };
  const before = flat(was, "", new Map());
  const after = flat(now, "", new Map());
  const changed = sorted([...before.keys(), ...after.keys()]).filter(
    (field) => canonicalJson(before.get(field)) !== canonicalJson(after.get(field)),
  );
  return changed.map((field) => ({
    field,
    ...(before.has(field) ? { was: before.get(field) as Json } : {}),
    ...(after.has(field) ? { now: after.get(field) as Json } : {}),
  }));
}
