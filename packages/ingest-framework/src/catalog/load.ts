import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { coreLog } from "@openconditions/core";
import { type ParseError, parse as parseJsonc, printParseErrorCode } from "jsonc-parser";
import type { z } from "zod";
import { feedAccounts } from "./credentials.js";
import type { IngestDomain } from "./domain.js";
import { type Region, regionOfFile } from "./ids.js";
import {
  CREDENTIALS_FILE,
  duplicateIdIssues,
  feedIdIn,
  formatCatalogIssue,
  lintCatalog,
} from "./lint.js";
import { toCatalogFeed } from "./resolve.js";
import { materializeCatalogChildren } from "./resolvers.js";
import { credentialsFileSchema, regionFileSchema } from "./schema.js";
import type { CatalogFeed, CredentialField, FeedDefinition, Maintainer } from "./types.js";

/** One `feeds/<domain>/<region>.jsonc` file as read. */
export interface CatalogFile {
  path: string;
  domain: string;
  region: Region;
  maintainers: Maintainer[];
  /** The file's `$schema`, which the lint holds to the domain's generated schema. */
  $schema?: string;
  feeds: FeedDefinition[];
}

/** `feeds/credentials.jsonc`: credential fields shared by several feeds, by group. */
export interface SharedCredentials {
  groups: Readonly<Record<string, Readonly<Record<string, CredentialField>>>>;
}

/** A catalogue's files as read, before it is linted or resolved. */
export interface CatalogFiles {
  files: CatalogFile[];
  credentials: SharedCredentials;
}

/** One feed this instance defines itself, as its region file would hold it. */
export interface LocalFeed {
  domain: string;
  region: string;
  definition: unknown;
}

export interface Catalog {
  /** What the scheduler polls: enabled feeds, catalogue parents replaced by their approved children. */
  feeds: readonly CatalogFeed[];
  /**
   * The enabled feeds as written, catalogue parents included: what the instance
   * credits, a catalogue's children being credited through their parent.
   */
  sources: readonly CatalogFeed[];
  /** Catalogue children not approved: shown to operators, never polled. */
  discovered: readonly CatalogFeed[];
  /** Feeds kept in the catalogue with a reason, never polled. */
  disabled: readonly CatalogFeed[];
  /**
   * The release's own definitions of feeds the instance defines itself: what
   * they withhold counts as well, so a definition of one's own widens nothing.
   */
  overridden: readonly CatalogFeed[];
  /**
   * The children of disabled registries. None of them is offered, and what is
   * kept of one still follows the rights its definition states now.
   */
  retired: readonly CatalogFeed[];
  credentials: SharedCredentials;
}

/** A catalogue that cannot be used as it is written; its message names each thing that is wrong. */
export class InvalidCatalog extends Error {}

/** Generated JSON Schemas sit beside the domain directories. */
const SCHEMA_DIR = "schema";

/** `file:line:column` of an offset, both 1-based. */
function position(file: string, text: string, offset: number): string {
  const before = text.slice(0, offset).split("\n");
  return `${file}:${before.length}:${(before.at(-1)?.length ?? 0) + 1}`;
}

/** A JSONC text as a value; syntax errors are pushed as `file:line:column: message`. */
function parseText(file: string, text: string, errors: string[]): unknown {
  const parseErrors: ParseError[] = [];
  const value: unknown = parseJsonc(text, parseErrors, { allowTrailingComma: true });
  for (const e of parseErrors) {
    errors.push(`${position(file, text, e.offset)}: ${printParseErrorCode(e.error)}`);
  }
  return parseErrors.length > 0 ? undefined : value;
}

/** A zod issue path as `feeds[3].endpoints.main.url`. */
function issuePath(segments: readonly PropertyKey[]): string {
  return segments
    .map((s, i) => (typeof s === "number" ? `[${s}]` : `${i === 0 ? "" : "."}${String(s)}`))
    .join("");
}

function schemaErrors(file: string, error: z.ZodError): string[] {
  return error.issues.map((i) => `${file} ${issuePath(i.path) || "(root)"}: ${i.message}`);
}

function regionFile(
  file: string,
  domain: IngestDomain,
  region: Region,
  value: unknown,
  errors: string[],
): CatalogFile | undefined {
  const res = regionFileSchema(domain.feedShape).safeParse(value);
  if (!res.success) {
    errors.push(...schemaErrors(file, res.error));
    return undefined;
  }
  const data = res.data as {
    $schema?: string;
    maintainers?: Maintainer[];
    feeds: FeedDefinition[];
  };
  const out: CatalogFile = {
    path: file,
    domain: domain.id,
    region,
    maintainers: data.maintainers ?? [],
    feeds: data.feeds,
  };
  if (data.$schema !== undefined) out.$schema = data.$schema;
  return out;
}

function sharedCredentials(file: string, value: unknown, errors: string[]): SharedCredentials {
  const res = credentialsFileSchema.safeParse(value);
  if (res.success) return { groups: res.data.credentials };
  errors.push(...schemaErrors(file, res.error));
  return { groups: {} };
}

function regionOf(file: string, errors: string[]): Region | undefined {
  try {
    return regionOfFile(file);
  } catch (err) {
    errors.push((err as Error).message);
    return undefined;
  }
}

function throwIfAny(errors: string[], what: string): void {
  if (errors.length > 0) throw new InvalidCatalog(`${what}:\n  ${errors.join("\n  ")}`);
}

/** One file of a catalogue: where it lies below the catalogue, what to call it, and its text. */
interface CatalogText {
  path: string;
  label: string;
  text: string;
}

/** Reads a catalogue's texts; every problem is collected and thrown at once. */
function parseCatalog(
  what: string,
  texts: readonly CatalogText[],
  domains: readonly IngestDomain[],
  errors: string[] = [],
): CatalogFiles {
  const files: CatalogFile[] = [];
  let credentials: SharedCredentials = { groups: {} };
  for (const { path: at, label, text } of texts) {
    const value = parseText(label, text, errors);
    if (at === CREDENTIALS_FILE) {
      if (value !== undefined) credentials = sharedCredentials(label, value, errors);
      continue;
    }
    const domain = domains.find((d) => d.id === path.posix.dirname(at));
    const region = regionOf(label, errors);
    if (domain === undefined) errors.push(`${label}: of no known domain`);
    if (domain === undefined || region === undefined || value === undefined) continue;
    const parsed = regionFile(label, domain, region, value, errors);
    if (parsed) files.push(parsed);
  }
  errors.push(...duplicateIdIssues(files).map(formatCatalogIssue));
  throwIfAny(errors, `invalid feed catalogue ${what}`);
  return { files, credentials };
}

/**
 * Reads a catalogue directory: `<dir>/<domain>/<region>.jsonc` for each known
 * domain and `<dir>/credentials.jsonc`. A directory that names no domain is an
 * error (except the generated `schema/`), and so are a file in a domain
 * directory that is not `.jsonc` (hidden files are skipped) and an id written twice. Every
 * problem is collected and thrown at once, naming `file:line:column` for a
 * syntax error and `file feeds[i].path` for a schema error.
 *
 * `otherDomains: "ignore"` reads only the given domains' directories and
 * leaves the rest unread, for a reader that wants one domain's feeds (a
 * domain package's own tests); the service and `feeds:lint` pass every domain
 * and keep the default, where an unknown directory is an error.
 */
export function readCatalogDir(
  dir: string,
  domains: readonly IngestDomain[],
  opts: { otherDomains?: "error" | "ignore" } = {},
): CatalogFiles {
  const errors: string[] = [];
  const texts: CatalogText[] = [];
  const read = (at: string) => {
    const label = path.join(dir, at);
    texts.push({ path: at, label, text: readFileSync(label, "utf8") });
  };

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === SCHEMA_DIR) continue;
    if (opts.otherDomains !== "ignore" && !domains.some((d) => d.id === entry.name)) {
      errors.push(`${path.join(dir, entry.name)}: unknown domain directory ${entry.name}`);
    }
  }

  for (const domain of domains) {
    const domainDir = path.join(dir, domain.id);
    if (!existsSync(domainDir)) continue;
    for (const name of readdirSync(domainDir).sort()) {
      // A hidden file (Finder's `.DS_Store`, an editor's swap file) is no one's region file.
      if (name.startsWith(".")) continue;
      // Anything else would silently not load: a renamed or misnamed file is an error.
      if (name.endsWith(".jsonc")) read(`${domain.id}/${name}`);
      else errors.push(`${path.join(domainDir, name)}: not a region file (<region>.jsonc)`);
    }
  }
  if (existsSync(path.join(dir, CREDENTIALS_FILE))) read(CREDENTIALS_FILE);
  return parseCatalog(dir, texts, domains, errors);
}

/** {@link readCatalogDir} for files a release holds, by their path below its catalogue. */
export function readCatalogTexts(
  what: string,
  texts: ReadonlyMap<string, string>,
  domains: readonly IngestDomain[],
): CatalogFiles {
  return parseCatalog(
    what,
    [...texts].map(([at, text]) => ({ path: at, label: `${what}/${at}`, text })),
    domains,
  );
}

/** Where the files of the instance's own feeds are said to lie. */
const LOCAL = "local";

/** The instance's own feeds as region files; throws, naming each, when one is malformed. */
function localFiles(feeds: readonly LocalFeed[], domains: readonly IngestDomain[]): CatalogFile[] {
  const errors: string[] = [];
  const grouped = new Map<string, LocalFeed[]>();
  for (const feed of feeds) {
    const key = `${feed.domain}/${feed.region}`;
    grouped.set(key, [...(grouped.get(key) ?? []), feed]);
  }
  const files = [...grouped].flatMap(([key, [first, ...rest]]) => {
    const label = `${LOCAL}/${key}.jsonc`;
    const domain = domains.find((d) => d.id === first?.domain);
    if (domain === undefined || first === undefined) {
      errors.push(`${label}: of no known domain`);
      return [];
    }
    const region = regionOf(label, errors);
    if (region === undefined) return [];
    const value = {
      $schema: `../${SCHEMA_DIR}/${domain.id}.schema.json`,
      feeds: [first, ...rest].map(({ definition }) => definition),
    };
    return regionFile(label, domain, region, value, errors) ?? [];
  });
  errors.push(...duplicateIdIssues(files).map(formatCatalogIssue));
  throwIfAny(errors, "invalid local feed definitions");
  return files;
}

/** The id a feed the instance defines itself goes by; throws when it is malformed. */
export function localFeedId(feed: LocalFeed, domains: readonly IngestDomain[]): string {
  const [file] = localFiles([feed], domains);
  const [definition] = file?.feeds ?? [];
  if (file === undefined || definition === undefined)
    throw new InvalidCatalog("no feed is defined");
  return feedIdIn(file, definition);
}

const dataCadence = (feed: FeedDefinition) =>
  Math.min(
    ...Object.values(feed.endpoints)
      .filter(({ decoder }) => decoder === undefined)
      .map(({ cadenceSec }) => cadenceSec),
  );

/**
 * What a definition of one's own may not change of the release's: a feed it
 * keeps disabled stays so, and no publisher is asked more often or faster
 * than the release established. Rights are held together by the policy.
 */
function overrideErrors(id: string, own: FeedDefinition, release: FeedDefinition): string[] {
  const errors: string[] = [];
  if (release.disabled && !own.disabled) {
    errors.push(`${id}: the release keeps it disabled (${release.disabled.reason})`);
  }
  for (const [role, { cadenceSec }] of Object.entries(own.endpoints)) {
    // One the release does not have is held to the fastest data it does.
    const least = release.endpoints[role]?.cadenceSec ?? dataCadence(release);
    if (cadenceSec < least) {
      errors.push(`${id}: its ${role} polled more often than every ${least} s`);
    }
  }
  for (const [limit, unit] of [
    ["perMinute", "minute"],
    ["perDay", "day"],
  ] as const) {
    const most = release.requestLimits?.[limit];
    if (most !== undefined && (own.requestLimits?.[limit] ?? Number.POSITIVE_INFINITY) > most) {
      errors.push(`${id}: more than its publisher's ${most} requests a ${unit}`);
    }
  }
  return errors;
}

function resolved(
  file: CatalogFile,
  feed: FeedDefinition,
  credentials: SharedCredentials,
): CatalogFeed {
  return toCatalogFeed(feed, {
    domain: file.domain,
    region: file.region,
    file: file.path,
    maintainers: file.maintainers,
    shared: credentials.groups,
  });
}

/**
 * A provider account can serve several feeds even when only one of them
 * declares its allowance. Bind the strictest declared limit to every user of
 * the account, including a sibling selected without the declaring feed.
 */
function withSharedLimits(feeds: CatalogFeed[]): CatalogFeed[] {
  const limits = new Map<string, number>();
  for (const feed of feeds) {
    const daily = feed.requestLimits?.perDay;
    if (daily === undefined) continue;
    for (const account of feedAccounts(feed)) {
      limits.set(account, Math.min(daily, limits.get(account) ?? daily));
    }
  }
  return feeds.map((feed) => {
    const shared = feedAccounts(feed).flatMap((account) => {
      const limit = limits.get(account);
      return limit === undefined ? [] : [[account, limit] as const];
    });
    return shared.length ? { ...feed, dailyByAccount: Object.fromEntries(shared) } : feed;
  });
}

/**
 * The catalogue the service runs: a release's files with the instance's own
 * feeds over them by id, linted as a whole (any `error` throws, each
 * `warning` is logged), each feed resolved, disabled feeds set apart and
 * catalogue parents replaced by their approved children.
 */
export function assembleCatalog(
  domains: readonly IngestDomain[],
  release: CatalogFiles,
  opts: { local?: readonly LocalFeed[]; now?: Date } = {},
): Catalog {
  const own = localFiles(opts.local ?? [], domains);
  const ownById = new Map(
    own.flatMap((file) => file.feeds.map((feed) => [feedIdIn(file, feed), feed] as const)),
  );
  const replaced: { file: CatalogFile; feed: FeedDefinition }[] = [];
  const kept = release.files.map((file) => ({
    ...file,
    feeds: file.feeds.filter((feed) => {
      if (!ownById.has(feedIdIn(file, feed))) return true;
      replaced.push({ file, feed });
      return false;
    }),
  }));
  throwIfAny(
    replaced.flatMap(({ file, feed }) => {
      const id = feedIdIn(file, feed);
      return overrideErrors(id, ownById.get(id) as FeedDefinition, feed);
    }),
    "local feed definitions go beyond the release",
  );
  const files = [...kept, ...own];
  const { credentials } = release;

  const issues = lintCatalog(files, credentials, domains, opts.now ?? new Date());
  const errors = issues.filter((i) => i.level === "error");
  throwIfAny(errors.map(formatCatalogIssue), "feed catalogue has errors");
  for (const warning of issues.filter((i) => i.level === "warning")) {
    coreLog.warn(`[catalog] ${formatCatalogIssue(warning)}`);
  }

  const feeds = files.flatMap((file) =>
    file.feeds.map((feed) => resolved(file, feed, credentials)),
  );
  // Its issues are the lint's, already thrown or logged above.
  const enabled = feeds.filter((feed) => !feed.disabled);
  const { scheduled, discovered } = materializeCatalogChildren(enabled, domains);
  const disabled = feeds.filter((feed) => feed.disabled);
  // A disabled registry grants no admission, so its children are resolved without
  // the approvals, which may be missing or outdated by now.
  const retired = materializeCatalogChildren(
    disabled.flatMap((feed) =>
      feed.catalog?.approvedChildren === undefined
        ? []
        : [{ ...feed, catalog: { ...feed.catalog, approvedChildren: [] } }],
    ),
    domains,
  );
  return {
    feeds: withSharedLimits(scheduled),
    sources: enabled,
    discovered,
    disabled,
    retired: retired.discovered,
    overridden: replaced.map(({ file, feed }) => resolved(file, feed, credentials)),
    credentials,
  };
}

/** {@link assembleCatalog} of a catalogue directory. */
export function loadCatalog(
  domains: readonly IngestDomain[],
  dir: string,
  opts: Parameters<typeof assembleCatalog>[2] = {},
): Catalog {
  return assembleCatalog(domains, readCatalogDir(dir, domains), opts);
}
