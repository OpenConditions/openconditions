import { slotFacts } from "@openconditions/importer-contract";
import { ATTRIBUTION_YEAR, unknownAttributionPlaceholders } from "../attribution.js";
import { assertPublicUrl } from "../egress.js";
import { providerMethodIssues } from "../provider-policy.js";
import { SETTING_BASE } from "./address.js";
import { cellRadiusKm, usesCellPlaceholder } from "./cells.js";
import {
  credentialEnvName,
  credentialRefs,
  isSettingsGroup,
  oauthGrantKey,
} from "./credentials.js";
import type { IngestDomain } from "./domain.js";
import { deriveFeedId } from "./ids.js";
import { licenseInfo } from "./licenses.js";
import type { CatalogFile, SharedCredentials } from "./load.js";
import { toCatalogFeed } from "./resolve.js";
import {
  type CatalogResolver,
  catalogResolverFor,
  materializeCatalogChildren,
  registryUrl,
} from "./resolvers.js";
import { type ResourceTerms, resourceDeclaration } from "./terms.js";
import type { FeedDefinition } from "./types.js";

/** One finding of the catalogue checks; an `error` stops the catalogue from loading. */
export interface CatalogIssue {
  level: "error" | "warning";
  file: string;
  feedId?: string;
  message: string;
}

/** The file of shared credentials, beside the domain directories. */
export const CREDENTIALS_FILE = "credentials.jsonc";

/** An issue as one line: `file: feed-id: message`. */
export function formatCatalogIssue(issue: CatalogIssue): string {
  return [issue.file, issue.feedId, issue.message].filter(Boolean).join(": ");
}

/** The `$schema` a region file of `domain` names, relative to the file. */
function regionFileSchemaRef(domain: string): string {
  return `../schema/${domain}.schema.json`;
}

/** The URLs a feed fetches whose host its definition has: all but those that begin with a setting. */
function writtenFetchUrls(feed: FeedDefinition): { label: string; url: string }[] {
  const out: { label: string; url: string }[] = [];
  for (const [role, endpoint] of Object.entries(feed.endpoints)) {
    // A walked endpoint's URL is each link found below a listing, never
    // written: the listing's own URL is what the catalogue can check.
    if (endpoint.each?.links !== undefined) continue;
    for (const url of endpoint.urls ?? (endpoint.url ? [endpoint.url] : [])) {
      out.push({ label: `endpoint ${role} URL`, url });
    }
  }
  if (
    feed.auth?.kind === "oauth2-client-credentials" ||
    feed.auth?.kind === "oauth2-authorization-code"
  ) {
    out.push({ label: "auth tokenUrl", url: feed.auth.tokenUrl });
  }
  if (feed.auth?.kind === "oauth2-authorization-code") {
    out.push({ label: "auth authorizeUrl", url: feed.auth.authorizeUrl });
  }
  return out.filter(({ url }) => !SETTING_BASE.test(url));
}

/** A feed's id from its definition and the region of the file it is written in. */
export function feedIdIn(file: CatalogFile, feed: FeedDefinition): string {
  return deriveFeedId({ region: file.region, ...feed });
}

/** Ids written twice across the files of every domain, each naming both files. */
export function duplicateIdIssues(files: readonly CatalogFile[]): CatalogIssue[] {
  const first = new Map<string, string>();
  const issues: CatalogIssue[] = [];
  for (const file of files) {
    for (const feed of file.feeds) {
      const id = feedIdIn(file, feed);
      const seen = first.get(id);
      if (seen === undefined) first.set(id, file.path);
      else {
        issues.push({
          level: "error",
          file: file.path,
          feedId: id,
          message: `feed id ${id} is written in both ${seen} and ${file.path}`,
        });
      }
    }
  }
  return issues;
}

function formatIssues(feed: FeedDefinition, domain: IngestDomain): string[] {
  const out: string[] = [];
  if (!domain.products.includes(feed.product)) {
    out.push(
      `product ${feed.product} is not a ${domain.id} product (${domain.products.join(", ")})`,
    );
  }
  // Own keys only: a name like `toString` must not find an Object member.
  const format = Object.hasOwn(domain.slots, feed.format) ? domain.slots[feed.format] : undefined;
  if (!format) return [...out, `format ${feed.format} is unknown to domain ${domain.id}`];
  if (!format.products.includes(feed.product)) {
    out.push(`format ${feed.format} does not serve product ${feed.product}`);
  }
  for (const [role, spec] of Object.entries(format.roles)) {
    if (spec.required && !feed.endpoints[role]) {
      out.push(`required endpoint ${role} is missing (format ${feed.format})`);
    }
  }
  for (const [role, endpoint] of Object.entries(feed.endpoints)) {
    const spec = Object.hasOwn(format.roles, role) ? format.roles[role] : undefined;
    if (!spec) {
      out.push(`format ${feed.format} has no endpoint role ${role}`);
    } else if (spec.decoders === undefined) {
      if (endpoint.decoder !== undefined) out.push(`endpoint ${role} takes no decoder`);
    } else if (endpoint.decoder === undefined) {
      out.push(`endpoint ${role} needs a decoder (${spec.decoders.join(", ")})`);
    } else if (!spec.decoders.includes(endpoint.decoder)) {
      out.push(
        `endpoint ${role} decoder ${endpoint.decoder} is not one of ${spec.decoders.join(", ")}`,
      );
    }
  }
  return out;
}

/** The request texts of one endpoint that a cell placeholder may appear in. */
function requestTexts(endpoint: FeedDefinition["endpoints"][string]): string[] {
  return [
    endpoint.url,
    ...(endpoint.urls ?? []),
    endpoint.body,
    ...Object.values(endpoint.headers ?? {}),
  ].filter((text): text is string => text !== undefined);
}

/**
 * A catalogue parent's children are fetched by the fan-out, which neither
 * follows nor impersonates.
 */
function catalogEndpointIssues(feed: FeedDefinition): string[] {
  if (!feed.catalog) return [];
  return Object.entries(feed.endpoints).flatMap(([role, endpoint]) =>
    (["follow", "impersonate"] as const)
      .filter((field) => endpoint[field])
      .map((field) => `catalogue feed endpoint ${role} cannot use ${field}`),
  );
}

/**
 * Fetch options an endpoint would ignore without a word: reference data and a
 * streamed body are fetched plainly, so `follow`, `pagination` and
 * `impersonate` do nothing there; a `follow.pattern` without a capture group
 * never yields a URL.
 */
function ignoredOptionIssues(feed: FeedDefinition, domain: IngestDomain): string[] {
  const format = Object.hasOwn(domain.slots, feed.format) ? domain.slots[feed.format] : undefined;
  return Object.entries(feed.endpoints).flatMap(([role, endpoint]) => {
    const plain =
      endpoint.decoder !== undefined || endpoint.reference !== undefined
        ? "is reference data"
        : format?.modes.includes("stream") && role === "main"
          ? "is streamed"
          : undefined;
    const ignored =
      plain === undefined
        ? []
        : (["follow", "impersonate", "pagination"] as const)
            .filter((field) => endpoint[field] !== undefined && endpoint[field] !== false)
            .map((field) => `endpoint ${role} ${plain}, which ignores ${field}`);
    const pattern = endpoint.follow?.pattern;
    // An empty alternative always matches, so the match lists every group.
    const captures =
      pattern === undefined ? 1 : (new RegExp(`${pattern}|`).exec("")?.length ?? 1) - 1;
    return [
      ...ignored,
      ...(captures === 0
        ? [`endpoint ${role} follow.pattern has no capture group for the URL`]
        : []),
    ];
  });
}

/**
 * A per-item endpoint reads its ids from another data role of the same feed,
 * which is fetched itself (not reference data, not another per-item role), so
 * the source is always fetched before the roles that read it.
 */
function eachIssues(feed: FeedDefinition): string[] {
  return Object.entries(feed.endpoints).flatMap(([role, endpoint]) => {
    if (!endpoint.each) return [];
    // Only a feed's own bulk poll fetches a per-item role after its source
    // and hands it the source's payload; an on-demand cell fetch and a
    // catalogue's resolved children have no such step.
    if (feed.accessMode === "on_demand") {
      return [`endpoint ${role} each cannot be used by an on_demand feed`];
    }
    if (feed.catalog) return [`endpoint ${role} each cannot be used by a catalogue feed`];
    const source = Object.hasOwn(feed.endpoints, endpoint.each.role)
      ? feed.endpoints[endpoint.each.role]
      : undefined;
    if (!source) return [`endpoint ${role} each names ${endpoint.each.role}, which is not a role`];
    if (endpoint.each.role === role) return [`endpoint ${role} each cannot read its own payload`];
    if (source.decoder !== undefined || source.reference !== undefined) {
      return [`endpoint ${role} each reads ${endpoint.each.role}, which is reference data`];
    }
    if (source.each) {
      return [`endpoint ${role} each reads ${endpoint.each.role}, which is itself per-item`];
    }
    // A walk carries the feed's credentials to wherever its listing lies.
    if (endpoint.each.links && source.follow) {
      return [
        `endpoint ${role} walks the links of ${endpoint.each.role}, which is followed to an address its publisher names`,
      ];
    }
    return [];
  });
}

function onDemandIssues(feed: FeedDefinition, domain: IngestDomain): string[] {
  const out: string[] = [];
  const format = Object.hasOwn(domain.slots, feed.format) ? domain.slots[feed.format] : undefined;
  const onDemand = feed.accessMode === "on_demand";
  const usesCell = (endpoint: FeedDefinition["endpoints"][string]) =>
    requestTexts(endpoint).some(usesCellPlaceholder);

  if (!onDemand) {
    if (feed.onDemand) out.push("bulk feed cannot have onDemand");
    if (
      format &&
      !format.modes.includes("full") &&
      !format.modes.includes("stream") &&
      format.modes.includes("cell")
    ) {
      out.push(`format ${feed.format} requires on_demand access`);
    }
    for (const [role, endpoint] of Object.entries(feed.endpoints)) {
      if (usesCell(endpoint)) out.push(`bulk feed endpoint ${role} uses a cell placeholder`);
    }
    return out;
  }

  if (!feed.onDemand) out.push("on_demand feed needs onDemand");
  // A read's cell fetch holds no grants: only the polls refresh them.
  if (feed.auth?.kind === "oauth2-authorization-code") {
    out.push("on_demand feed cannot use oauth2-authorization-code auth");
  }
  const bbox = feed.coverage?.bbox;
  if (!bbox) out.push("on_demand feed needs coverage.bbox");
  if (format && (format.kind !== "features" || !format.produces)) {
    out.push(`format ${feed.format} must be a features format that declares produces`);
  } else if (format && slotFacts(format).footprint !== "cell") {
    out.push(`format ${feed.format} does not read the answer of one cell`);
  }
  const dataEndpoints = Object.values(feed.endpoints).filter((e) => e.decoder === undefined);
  if (!dataEndpoints.some(usesCell)) {
    out.push("on_demand feed needs a data endpoint that uses a cell placeholder");
  }
  if (feed.onDemand && bbox) {
    const [lon, lat] = feed.onDemand.probe;
    if (lon < bbox[0] || lon > bbox[2] || lat < bbox[1] || lat > bbox[3]) {
      out.push(`onDemand probe outside coverage.bbox ([${lon}, ${lat}])`);
    }
  }
  const maxRadiusKm = feed.requestLimits?.maxRadiusKm;
  if (feed.onDemand && maxRadiusKm !== undefined) {
    const { cellDeg } = feed.onDemand;
    const radius = cellRadiusKm({ id: "", west: 0, south: 0, east: cellDeg, north: cellDeg });
    if (maxRadiusKm < radius) {
      out.push(
        `requestLimits.maxRadiusKm ${maxRadiusKm} is below the ${radius} km radius of a ${cellDeg} degree cell`,
      );
    }
  }
  return out;
}

/** The group of a shared ref (`@group.field`); undefined for a feed field. */
function sharedGroup(ref: string): string | undefined {
  return ref.startsWith("@") ? ref.slice(1).split(".")[0] : undefined;
}

function isDeclared(ref: string, feed: FeedDefinition, shared: SharedCredentials): boolean {
  const group = sharedGroup(ref);
  if (group === undefined) return Object.hasOwn(feed.credentials ?? {}, ref);
  const field = ref.slice(group.length + 2);
  const entries = Object.hasOwn(shared.groups, group) ? shared.groups[group] : undefined;
  return entries !== undefined && Object.hasOwn(entries, field);
}

function credentialIssues(feed: FeedDefinition, shared: SharedCredentials): string[] {
  const out: string[] = [];
  const used = new Set<string>();
  for (const { ref } of credentialRefs(feed)) {
    used.add(ref);
    if (!isDeclared(ref, feed, shared)) {
      out.push(`credential ${ref} is neither a feed field nor a shared field`);
    }
  }
  for (const field of Object.keys(feed.credentials ?? {})) {
    if (!used.has(field)) out.push(`credential ${field} is never used`);
  }
  return out;
}

/** A declared credential field: the env var it is read from, and who declares it where. */
interface CredentialDeclaration {
  env: string;
  /** `feed <owner> field <field>` or `shared field @<group>.<field>`; two are one when equal. */
  label: string;
  file: string;
  feedId?: string;
}

/** The fields a feed (or a catalogue child, under its parent's id) declares. */
function feedDeclarations(
  ownerId: string,
  feed: Pick<FeedDefinition, "credentials">,
  file: string,
  feedId: string,
): CredentialDeclaration[] {
  return Object.keys(feed.credentials ?? {}).map((field) => ({
    env: credentialEnvName(ownerId, field),
    label: `feed ${ownerId} field ${field}`,
    file,
    feedId,
  }));
}

/**
 * Two declarations that read one env var (`<OWNER>_<FIELD>` read with `-` as
 * `_`, so `xx-op-flow` `events_k` and `xx-op-flow-events` `k` are one name; and
 * a credential is also read from `<NAME>_FILE`, so a field `k_file` is `k`'s
 * file): each would read the other's value. The later one is the error,
 * naming both.
 */
function envNameIssues(declarations: readonly CredentialDeclaration[]): CatalogIssue[] {
  const first = new Map<string, { declaration: CredentialDeclaration; as: string }>();
  const issues: CatalogIssue[] = [];
  const described = ({ declaration, as }: { declaration: CredentialDeclaration; as: string }) =>
    as === declaration.env ? declaration.label : `${declaration.label} (as ${as})`;
  // One issue per pair: two names alike share their `_FILE` variants too.
  const reported = new Set<string>();
  for (const declaration of declarations) {
    for (const name of [declaration.env, `${declaration.env}_FILE`]) {
      const read = { declaration, as: name };
      const seen = first.get(name);
      const pair = `${seen?.declaration.label}\n${declaration.label}`;
      if (seen === undefined) first.set(name, read);
      else if (seen.declaration.label !== declaration.label && !reported.has(pair)) {
        reported.add(pair);
        issues.push({
          level: "error",
          file: declaration.file,
          ...(declaration.feedId ? { feedId: declaration.feedId } : {}),
          message: `credential env name ${name} is derived by both ${described(seen)} and ${described(read)}`,
        });
      }
    }
  }
  return issues;
}

const isEvidenced = (feed: FeedDefinition, own: ResourceTerms | undefined) =>
  resourceDeclaration(feed, own).evidence !== null;

/** The licences a feed and its resources name that the registry does not know. */
function unknownLicenses(feed: FeedDefinition): string[] {
  const own = Object.values(feed.endpoints).flatMap(({ terms }) => terms?.license ?? []);
  return [...new Set([feed.license, ...own])].filter((license) => !licenseInfo(license));
}

function rightsIssues(feed: FeedDefinition): string[] {
  const unknown = unknownLicenses(feed);
  if (unknown.length > 0) return unknown.map((license) => `unknown licence ${license}`);
  if (feed.license === "NOASSERTION" && !feed.terms) {
    return ["licence NOASSERTION needs terms saying what is known"];
  }
  return [];
}

/** An attribution writes no placeholder but `{year}`, which every reader resolves. */
function attributionIssues(feed: FeedDefinition): string[] {
  return unknownAttributionPlaceholders(feed.attribution).map(
    (token) => `attribution placeholder ${token} is unknown; the only one is ${ATTRIBUTION_YEAR}`,
  );
}

function urlIssues(feed: FeedDefinition, shared: SharedCredentials): string[] {
  const out: string[] = [];
  for (const [role, { url, urls = [] }] of Object.entries(feed.endpoints)) {
    for (const address of url === undefined ? urls : [url, ...urls]) {
      // A review names the host of a setting. That of an account's field nobody would see.
      const [, ref = ""] = SETTING_BASE.exec(address) ?? [];
      if (ref !== "" && !isSettingsGroup(shared.groups[sharedGroup(ref) ?? ""] ?? {})) {
        out.push(`endpoint ${role} URL begins with ${ref}, which is no setting with a default`);
      }
    }
  }
  for (const { label, url } of writtenFetchUrls(feed)) {
    try {
      assertPublicUrl(url);
    } catch (err) {
      out.push(`${label} ${url} is not public: ${(err as Error).message}`);
    }
  }
  return out;
}

/**
 * Where a feed would send a credential for anyone on the way to read: every address
 * it is asked at, in a header or filled in, and those of its login.
 */
function confidentialityIssues(
  feed: FeedDefinition,
  groups: SharedCredentials["groups"],
): string[] {
  const { auth } = feed;
  // The client of a login can be public, and its tokens are not.
  const secret =
    auth?.kind === "oauth2-authorization-code" ||
    credentialRefs(feed).some(({ ref }) => {
      const group = sharedGroup(ref);
      return group === undefined || !isSettingsGroup(groups[group] ?? {});
    });
  const login = [
    ...(auth && "tokenUrl" in auth ? [{ label: "auth tokenUrl", url: auth.tokenUrl }] : []),
    ...(auth && "authorizeUrl" in auth
      ? [{ label: "auth authorizeUrl", url: auth.authorizeUrl }]
      : []),
  ];
  const asked = Object.entries(feed.endpoints).flatMap(([role, { url, urls = [] }]) =>
    (url === undefined ? urls : [url, ...urls]).map((url) => ({
      label: `endpoint ${role} URL`,
      url,
    })),
  );
  return [...login, ...(secret ? asked : [])].flatMap(({ label, url }) =>
    /^http:/i.test(url.trim()) ? [`${label} ${url} would send a credential unencrypted`] : [],
  );
}

/**
 * The catalogue as a whole, checked: unique ids across every domain; products,
 * formats, endpoint roles and decoders the domain declares; every credential
 * ref declared and every declared field used, a shared group serving at least
 * two feeds (one when every field has a default: a group of settings), no two
 * declared fields read from one env var (or its `_FILE`);
 * known licences, `NOASSERTION` with terms; no attribution placeholder but
 * `{year}`; public hosts; HTTPS wherever a credential is sent; no enabled feed asking its publisher in a way
 * the publisher forbids (`providerMethodIssues`); the domain's
 * `$schema` and its own feed checks (`lintFeed`); no future `disabled.since`; the
 * feeds of one OAuth2 grant agreeing on how it is obtained; and catalogue parents with a usable
 * registry URL, one per resolver, whose children resolve. Disabled feeds are
 * checked like the rest.
 *
 * With `pendingReview`, every enabled feed also needs licence evidence (the
 * publisher's statement in `terms.url` and the date it was read in
 * `terms.reviewedAt`) unless that list names it, and the list names only
 * enabled feeds still without it: a new feed cannot join without evidence,
 * and a reviewed one leaves the list.
 */
export function lintCatalog(
  files: CatalogFile[],
  credentials: SharedCredentials,
  domains: readonly IngestDomain[],
  now: Date = new Date(),
  pendingReview?: ReadonlySet<string>,
): CatalogIssue[] {
  const issues = duplicateIdIssues(files);
  const today = now.toISOString().slice(0, 10);
  // Pending ids no enabled feed accounts for: a removed or renamed feed.
  const unreviewedLeft = new Set(pendingReview ?? []);
  const groupUsers = new Map<string, number>();
  const scheduledBy = new Map<string, { id: string; file: string }>();
  const resolverParents = new Map<CatalogResolver, { id: string; file: string }>();
  // One login serves every feed of a grant, so they must ask for it alike.
  const grants = new Map<string, { id: string; auth: string }>();
  const declarations: CredentialDeclaration[] = Object.entries(credentials.groups).flatMap(
    ([group, fields]) =>
      Object.keys(fields).map((field) => ({
        env: credentialEnvName("", `@${group}.${field}`),
        label: `shared field @${group}.${field}`,
        file: CREDENTIALS_FILE,
      })),
  );

  for (const file of files) {
    const error = (message: string, feedId?: string) =>
      issues.push({ level: "error", file: file.path, ...(feedId ? { feedId } : {}), message });

    const domain = domains.find((d) => d.id === file.domain);
    if (!domain) {
      error(`unknown domain ${file.domain}`);
      continue;
    }
    if (file.$schema !== regionFileSchemaRef(domain.id)) {
      error(`$schema must be "${regionFileSchemaRef(domain.id)}"`);
    }

    for (const feed of file.feeds) {
      const id = feedIdIn(file, feed);
      const groups = new Set(credentialRefs(feed).map(({ ref }) => sharedGroup(ref)));
      for (const group of groups) {
        if (group !== undefined) groupUsers.set(group, (groupUsers.get(group) ?? 0) + 1);
      }

      const messages = [
        ...formatIssues(feed, domain),
        ...onDemandIssues(feed, domain),
        ...catalogEndpointIssues(feed),
        ...ignoredOptionIssues(feed, domain),
        ...eachIssues(feed),
        ...credentialIssues(feed, credentials),
        ...rightsIssues(feed),
        ...attributionIssues(feed),
        ...urlIssues(feed, credentials),
        ...confidentialityIssues(feed, credentials.groups),
        ...(feed.disabled ? [] : providerMethodIssues(feed, credentials.groups)),
        ...(domain.lintFeed?.(feed) ?? []),
      ];
      if (feed.disabled && feed.disabled.since > today) {
        messages.push(`disabled.since ${feed.disabled.since} is in the future`);
      }
      if (pendingReview && !feed.disabled) {
        // A resource's own licence needs its own statement: see `resourceDeclaration`.
        const reviewed = [undefined, ...Object.values(feed.endpoints).map((e) => e.terms)].every(
          (own) => !licenseInfo(own?.license ?? feed.license) || isEvidenced(feed, own),
        );
        unreviewedLeft.delete(id);
        if (!reviewed && !pendingReview.has(id)) {
          messages.push(
            "no licence evidence: set terms.url to the publisher's statement of its licence or terms and terms.reviewedAt to the date it was read",
          );
        } else if (reviewed && pendingReview.has(id)) {
          messages.push(`has licence evidence; remove it from ${PENDING_REVIEW_FILE}`);
        }
      }
      if (feed.auth?.kind === "oauth2-authorization-code") {
        const key = oauthGrantKey(id, feed.auth.clientId);
        const auth = JSON.stringify(feed.auth, Object.keys(feed.auth).sort());
        const first = grants.get(key);
        if (first === undefined) grants.set(key, { id, auth });
        else if (first.auth !== auth) {
          messages.push(`auth of OAuth2 grant ${key} differs from that of ${first.id}`);
        }
      }
      for (const message of messages) error(message, id);
      declarations.push(...feedDeclarations(id, feed, file.path, id));

      if (unknownLicenses(feed).length > 0) continue;
      try {
        const resolved = toCatalogFeed(feed, {
          domain: file.domain,
          region: file.region,
          file: file.path,
          maintainers: file.maintainers,
          shared: credentials.groups,
        });
        if (resolved.catalog) {
          const resolver = catalogResolverFor(resolved, domain.resolvers ?? []);
          // The snapshot, approved children and atlas entry are the resolver's:
          // a second parent would be handed the first one's registry.
          const parent = resolverParents.get(resolver);
          if (parent) {
            error(
              `catalogue resolver ${resolver.id} is already named by ${parent.id} (${parent.file}); a resolver serves one parent`,
              id,
            );
          } else resolverParents.set(resolver, { id, file: file.path });
          registryUrl(resolved, resolver.id);
          // A child's own fields are read under its parent's names.
          for (const child of resolver.snapshot) {
            if (!feed.disabled) {
              for (const issue of providerMethodIssues(
                { credentials: feed.credentials, ...child },
                credentials.groups,
              )) {
                error(`catalogue child ${child.qualifier}: ${issue}`, id);
              }
            }
            declarations.push(...feedDeclarations(id, child, file.path, id));
          }
        }
        // Check the schedule across all layers before admitting a remote snapshot.
        // Disabled parents still need their own approvals checked.
        const result = materializeCatalogChildren([resolved], [domain]);
        issues.push(...result.issues);
        if (!resolved.disabled) {
          for (const scheduled of result.scheduled) {
            const previous = scheduledBy.get(scheduled.id);
            if (previous && previous.id !== id) {
              error(
                `materialized catalogue produced duplicate ids: ${scheduled.id} also scheduled by ${previous.id} (${previous.file})`,
                id,
              );
            } else scheduledBy.set(scheduled.id, { id, file: file.path });
          }
        }
      } catch (err) {
        error((err as Error).message, id);
      }
    }
  }

  for (const [group, fields] of Object.entries(credentials.groups)) {
    const n = groupUsers.get(group) ?? 0;
    // A group of settings (where the instance reaches a service) is not an
    // account: one is shared by the feeds that will read it from the first on.
    const settings = isSettingsGroup(fields);
    const least = settings ? 1 : 2;
    if (n < least) {
      issues.push({
        level: "error",
        file: CREDENTIALS_FILE,
        message: `shared group ${group} is used by ${n} feed${n === 1 ? "" : "s"}; ${settings ? "a group of settings serves at least one" : "a group serves at least two"}`,
      });
    }
  }
  issues.push(...envNameIssues(declarations));
  for (const id of unreviewedLeft) {
    issues.push({
      level: "error",
      file: PENDING_REVIEW_FILE,
      feedId: id,
      message: "names no enabled feed; remove it",
    });
  }
  return issues;
}

/** The feeds whose licence evidence is outstanding, as `lintCatalog` takes them. */
export const PENDING_REVIEW_FILE = "feeds/rights-pending-review.json";
