import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { type Facts, plannedBy, sessionOf } from "@openconditions/importer-contract";
import {
  AcquisitionPort,
  type CatalogFeed,
  type CredentialValues,
  cellsCovering,
  createFetchState,
  type DecodedRecords,
  type FeedPayloads,
  type FetchFn,
  feedCredentialNames,
  feedSecretValues,
  fetchEndpoint,
  guardedFetch,
  guardOptionsFromEnv,
  loadCatalog,
  looksLikeHtml,
  makeAuthorizedFetch,
  missingCredentials,
  redactSecrets,
  redactUrl,
  type SkipCounts,
  skippedRecords,
} from "@openconditions/ingest-framework";
import { deploymentValues } from "../services/ingest/src/credentials/deployment.js";
import { domainOf, factsOf, INGEST_DOMAINS, slotOf } from "../services/ingest/src/domains.js";
import { interpretWith } from "../services/ingest/src/importers/auxiliary.js";
import { ImporterError } from "../services/ingest/src/importers/child-process.js";
import { type Compiled, decode } from "../services/ingest/src/importers/decode.js";
import { importers } from "../services/ingest/src/importers/installed.js";
import { acquire } from "../services/ingest/src/importers/plan.js";
import {
  type BodyStreamFactory,
  bodyStreamFrom,
} from "../services/ingest/src/pipeline/body-stream.js";
import { endpointUrls, plainPayloads } from "../services/ingest/src/pipeline/facts.js";
import { fetchStreamedBody, streamFeed } from "../services/ingest/src/pipeline/measured-data.js";
import { plannedRole } from "../services/ingest/src/pipeline/planned-role.js";
import { loadReference } from "../services/ingest/src/pipeline/reference.js";
import { digestOnlyTee } from "../services/ingest/src/raw/stream-tee.js";
import { FEEDS_DIR } from "./lib/catalog-paths.js";
import { type FeedFailure, renderReport } from "./lib/liveness-report.js";

/**
 * The live catalogue check: each feed of the given region files fetched and
 * parsed the way the ingest service polls it, reference data included. A
 * payload its reader refuses is an `error` (the definition is wrong: URL,
 * format, mapping), an index that plans the requests included; a fetch that fails
 * on the network or with an HTTP status, a web page where the format reads none
 * (the publisher's error or maintenance notice), a reference table that cannot be
 * loaded, or a well-formed payload with no records (nothing to report right now) is
 * a `warning`, and so is what a reader leaves out of its publisher's list. A feed whose credentials
 * are not set is skipped, so a runner without secrets checks the keyless feeds only. An
 * on-demand feed is fetched for one cell, the one holding its `onDemand.probe`.
 */

export interface FeedCheck {
  feed: CatalogFeed;
  feedId: string;
  level: "ok" | "skipped" | "warning" | "error";
  skipReason?: "keyed" | "disabled" | "unprobed" | "configuration";
  message?: string;
  /** Records the feed parsed into, when it was fetched. */
  records?: number;
  /** Source records the parse could not use, when it counted any: its skipped records included. */
  rejected?: number;
  /** What the parse left unread, by reason, when it skipped anything. */
  skipped?: SkipCounts;
  /** Source records that end by design (superseded, expired, a type left to another feed). */
  terminal?: number;
  /** Bytes of the payloads the parse read. */
  bytes?: number;
  /** How long the parse took, in milliseconds. */
  parseMs?: number;
}

/** What one parse kept and left, for the report line. */
type ParseStats = Pick<FeedCheck, "rejected" | "skipped" | "terminal" | "bytes" | "parseMs">;

/** How many publishers are asked at once; the feeds of one always follow each other. */
const PUBLISHERS_AT_ONCE = 4;
/** A whole first fetch can take a paced feed longer than a check should last. */
const FEED_TIMEOUT_MS = 8 * 60_000;

export interface FeedsCheckOptions {
  /** How long one feed may take before it is left as unfinished; overridden by tests. */
  feedTimeoutMs?: number;
  feedsDir: string;
  /** Region files whose feeds are checked; every file when absent. */
  files?: readonly string[];
  /** Replaces the egress-guarded fetch (tests). */
  fetch?: FetchFn;
  /** The environment of the run; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** What a feed's requests go by; as a deployment with this environment provisions it by default. */
  credentialsFor?: (feed: CatalogFeed) => CredentialValues;
  /** Monitoring excludes every configured credential/auth feed, even if an env value exists. */
  keylessOnly?: boolean;
  onProgress?: (
    event:
      | { kind: "plan"; feeds: CatalogFeed[] }
      | { kind: "result"; feed: CatalogFeed; result: FeedCheck },
  ) => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function recordCount(output: DecodedRecords): number {
  return (
    output.situations.length +
    output.features.length +
    output.observations.length +
    output.offers.length
  );
}

/**
 * The roles a feed's format parses itself (the others are reference data),
 * a role a per-item endpoint reads its ids from before the rest, as the
 * service fetches them.
 */
function dataRoles(feed: CatalogFeed): string[] {
  const roles = Object.entries(feed.endpoints)
    .filter(([, endpoint]) => endpoint.decoder === undefined)
    .map(([role]) => role);
  const sources = new Set(
    Object.values(feed.endpoints).flatMap((endpoint) =>
      endpoint.each ? [endpoint.each.role] : [],
    ),
  );
  return [...roles.filter((r) => sources.has(r)), ...roles.filter((r) => !sources.has(r))];
}

/** The roles of a feed whose answers are web pages: what its format reads, and the listings another role walks. */
function pageRoles(feed: CatalogFeed): ReadonlySet<string> {
  const read = Object.entries(slotOf(feed).roles).flatMap(([role, { html }]) =>
    html ? [role] : [],
  );
  const walked = Object.values(feed.endpoints).flatMap(({ each }) =>
    each?.links === undefined ? [] : [each.role],
  );
  return new Set([...read, ...walked]);
}

const WEB_PAGE = "answered with a web page, not feed data";

/** A document as it came, and whether it began as a web page does. */
function peeked(source: Readable): { body: Readable; isPage: () => boolean } {
  let head = Buffer.alloc(0);
  async function* chunks() {
    for await (const chunk of source) {
      if (head.length < 256) head = Buffer.concat([head, Buffer.from(chunk).subarray(0, 256)]);
      yield chunk;
    }
  }
  return { body: Readable.from(chunks()), isPage: () => looksLikeHtml(head) };
}

async function checkFeed(
  feed: CatalogFeed,
  fetchFor: (timeoutSec?: number) => FetchFn,
  credentialsFor: (feed: CatalogFeed) => CredentialValues,
  keylessOnly = false,
): Promise<FeedCheck> {
  const result = (
    level: FeedCheck["level"],
    message?: string,
    records?: number,
    stats: ParseStats = {},
  ): FeedCheck => ({
    feed,
    feedId: feed.id,
    level,
    ...(message !== undefined ? { message } : {}),
    ...(records !== undefined ? { records } : {}),
    ...stats,
  });

  if (feed.disabled)
    return { ...result("skipped", `disabled: ${feed.disabled.reason}`), skipReason: "disabled" };
  if (factsOf(feed).delivery === "generation")
    return {
      ...result(
        "skipped",
        "PUN full-generation acquisition requires the separate qualification route",
      ),
      skipReason: "unprobed",
    };
  if (keylessOnly && (feed.auth || feedCredentialNames(feed).some((name) => !name.setting))) {
    return {
      ...result("skipped", "keyless mode: configured credentials/auth are not tested"),
      skipReason: "keyed",
    };
  }
  const credentials = credentialsFor(feed);
  const missing = missingCredentials(feed, credentials);
  if (missing.length > 0)
    return {
      ...result("skipped", `missing configuration: ${missing.join(", ")}`),
      skipReason: "keyed",
    };
  if (feed.auth?.kind === "oauth2-authorization-code") {
    return {
      ...result("skipped", "reads an OAuth2 grant, which only the ingest service holds"),
      skipReason: "keyed",
    };
  }

  let slot: ReturnType<typeof slotOf>;
  try {
    slot = slotOf(feed);
  } catch (err) {
    return result("error", errorText(err));
  }
  const acquisition = plannedBy(slot, feed);
  // A stateless probe cannot share JMA's durable deduplication/quota or reconcile
  // rolling reports. Do not download a second copy or misreport index absence.
  if (acquisition?.sharedBudget)
    return result(
      "warning",
      "JMA requires the durable worker with shared egress accounting; observed-report coverage is incomplete. Use the recorded acquisition/worker/API qualification receipt.",
    );
  const secrets = feedSecretValues(feed, credentials);
  const redact = (s: string) => redactSecrets(redactUrl(s), secrets);
  const fetchFn = makeAuthorizedFetch(feed, fetchFor(), credentials);
  const warnings: string[] = [];
  if (acquisition !== undefined && sessionOf(slot, feed) !== undefined) {
    // The whole plan from a state of none, as the first poll of an installation.
    let port: AcquisitionPort | undefined;
    const signal = AbortSignal.timeout(acquisition.timeoutSec * 1000);
    // Whether the publisher still owes the last request its answer.
    let unanswered = false;
    try {
      const planned: Facts = {
        fetchedAt: new Date().toISOString(),
        cadenceSec: feed.cadenceSec,
        endpointUrls: endpointUrls(feed, credentials),
        retained: [],
      };
      port = new AcquisitionPort({
        limits: acquisition,
        fetch: async (input, init) => {
          unanswered = true;
          const response = await fetchFn(input, init);
          unanswered = !response.ok;
          return response;
        },
        signal,
        now: () => Date.parse(planned.fetchedAt),
      });
      const acquired = await acquire(importers(), { feed, facts: planned, port, signal });
      const started = performance.now();
      const { output, skipped } = await decode(importers(), {
        feed,
        mode: "full",
        facts: planned,
        acquired,
        signal,
      });
      return result(acquired.lacks ? "warning" : "ok", acquired.lacks, recordCount(output), {
        rejected: skippedRecords(skipped),
        ...(Object.keys(skipped).length > 0 ? { skipped } : {}),
        terminal: output.ended?.length ?? 0,
        bytes: acquired.answers.reduce((sum, { body }) => sum + (body?.length ?? 0), 0),
        parseMs: Math.round(performance.now() - started),
      });
    } catch (err) {
      if (port?.answers.some(({ body }) => body !== undefined && looksLikeHtml(body)))
        return result("warning", WEB_PAGE);
      // As below: a reader's refusal is a fault, and so is a limit of ours that does not suffice.
      if (err instanceof ImporterError) return result("error", redact(errorText(err)));
      if (signal.aborted) {
        const limit = `not finished after ${acquisition.timeoutSec} s`;
        return result("warning", `${limit}: what it answered so far was not assessed`);
      }
      return result(
        unanswered || err instanceof TypeError ? "warning" : "error",
        redact(errorText(err)),
      );
    }
  }

  const reference: Record<string, { decoder: string; table: Compiled }> = {};
  for (const [role, endpoint] of Object.entries(feed.endpoints)) {
    if (endpoint.decoder === undefined) continue;
    // As the service asks: the public files beside an offer without the feed's credentials.
    const send = endpoint.reference ? fetchFor() : fetchFn;
    const data = await loadReference(feed, role, send, Date.now, digestOnlyTee, credentials);
    if (data !== undefined) reference[role] = { decoder: endpoint.decoder, table: data };
    else if (slot.roles[role]?.required) {
      return result("warning", `${role} (${endpoint.decoder}) could not be loaded`);
    } else warnings.push(`${role} (${endpoint.decoder}) could not be loaded`);
  }
  const facts: Facts = {
    fetchedAt: new Date().toISOString(),
    cadenceSec: feed.cadenceSec,
    endpointUrls: endpointUrls(feed, credentials),
  };

  // A format too large to buffer is read as the service reads it, streamed.
  // A failure before the body opens is the network's; one while reading it,
  // the payload's.
  if (slot.modes.includes("stream")) {
    const open = bodyStreamFrom(fetchFn, redact);
    let opened = false;
    let isPage = () => false;
    const tracked: BodyStreamFactory = async (url, init) => {
      opened = false;
      const body = await open(url, init);
      opened = true;
      const document = peeked(body);
      isPage = document.isPage;
      return document.body;
    };
    try {
      const body = await fetchStreamedBody(feed, tracked, undefined, credentials);
      const { decoded } = await streamFeed(importers(), feed, body, { facts, reference });
      const records = recordCount(decoded.output);
      if (records === 0) warnings.push("parsed 0 records");
      return warnings.length > 0
        ? result("warning", warnings.join("; "), records)
        : result("ok", undefined, records);
    } catch (err) {
      if (isPage()) return result("warning", WEB_PAGE);
      return result(opened ? "error" : "warning", redact(errorText(err)));
    }
  }

  // An on-demand feed answers for a cell: the one holding its probe.
  const { onDemand, coverage } = feed;
  const cell =
    onDemand && coverage.bbox
      ? cellsCovering([...onDemand.probe, ...onDemand.probe], onDemand.cellDeg, coverage.bbox)[0]
      : undefined;
  const payloads: Record<string, readonly Buffer[]> = {};
  // Where each payload came from: a walk resolves its listings' links against it.
  const payloadUrls: Record<string, readonly string[]> = {};
  const pages = pageRoles(feed);
  for (const role of dataRoles(feed)) {
    // What came of a plan that did not end, by which its failure is judged.
    const received: Buffer[] = [];
    const eachRole = feed.endpoints[role]?.each?.role;
    const eachSource = eachRole === undefined ? undefined : payloads[eachRole];
    const eachSourceUrls = eachRole === undefined ? undefined : payloadUrls[eachRole];
    try {
      const fetched = await fetchEndpoint(feed, role, fetchFor(feed.endpoints[role]?.timeoutSec), {
        state: createFetchState(),
        slot: slotOf(feed),
        resolvers: domainOf(feed).resolvers,
        interpret: interpretWith(importers()),
        planned: plannedRole(importers(), facts),
        credentials,
        onHeldOver: async (responses) => {
          received.push(...responses.map(({ body }) => body));
        },
        ...(cell ? { cell } : {}),
        ...(eachSource ? { eachSource } : {}),
        ...(eachSourceUrls ? { eachSourceUrls } : {}),
      });
      if (fetched.status === "no-endpoint") {
        return {
          ...result("skipped", `endpoint ${role} resolves to no URL (missing configuration)`),
          skipReason: "configuration",
        };
      }
      if (fetched.status === "not-modified") continue;
      if (fetched.status === "partial") {
        const { failed, total } = fetched.partitions;
        warnings.push(`endpoint ${role}: ${failed} of ${total} URLs failed`);
      }
      if (fetched.status === "fetched" && fetched.lacks !== undefined)
        warnings.push(`endpoint ${role}: ${fetched.lacks}`);
      payloads[role] = fetched.buffers;
      payloadUrls[role] = fetched.urls;
      facts.payloadEvidence = { ...facts.payloadEvidence, [role]: fetched.payloads };
    } catch (err) {
      if (!pages.has(role) && received.some(looksLikeHtml))
        return result("warning", `endpoint ${role}: ${WEB_PAGE}`);
      // The publisher answered, and the reader that plans the requests refused it.
      return result(err instanceof ImporterError ? "error" : "warning", redact(errorText(err)));
    }
  }

  let records: number;
  let stats: ParseStats;
  try {
    // A cell's answer is read for that cell, as the service reads it.
    const started = performance.now();
    const { output, skipped } = await decode(importers(), {
      feed,
      mode: cell ? "cell" : "full",
      facts: cell ? { ...facts, cell } : facts,
      payloads: plainPayloads(payloads as FeedPayloads),
      reference,
    });
    const parseMs = Math.round(performance.now() - started);
    records = recordCount(output);
    const bytes = Object.values(payloads)
      .flat()
      .reduce((sum, buffer) => sum + buffer.length, 0);
    stats = {
      rejected: (output.rejected ?? 0) + skippedRecords(skipped),
      ...(Object.keys(skipped).length > 0 ? { skipped } : {}),
      ...(output.records !== undefined ? { terminal: output.records.terminal } : {}),
      bytes,
      parseMs,
    };
  } catch (err) {
    const page = Object.entries(payloads).find(
      ([role, bodies]) => !pages.has(role) && bodies.some(looksLikeHtml),
    );
    if (page !== undefined) return result("warning", `endpoint ${page[0]}: ${WEB_PAGE}`);
    return result("error", redact(errorText(err)));
  }
  // A reader refuses what it cannot read, so this is a feed with nothing to report right now.
  if (records === 0) warnings.push("parsed 0 records from a well-formed payload");
  return warnings.length > 0
    ? result("warning", warnings.join("; "), records, stats)
    : result("ok", undefined, records, stats);
}

/** The region files of the catalogue in `feedsDir`, as absolute paths. */
function regionFiles(feedsDir: string): Set<string> {
  return new Set(
    INGEST_DOMAINS.flatMap((domain) => {
      const dir = path.resolve(feedsDir, domain.id);
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => name.endsWith(".jsonc") && !name.startsWith("."))
        .map((name) => path.join(dir, name));
    }),
  );
}

/**
 * Loads the catalogue in `feedsDir` as the service would (throwing on a schema
 * or lint error) and checks each scheduled or disabled feed written in one of
 * `files`, in catalogue order. Catalogue children are checked under their
 * parent's file. Throws, naming them, on `files` that are no region file of
 * the catalogue, so a typo is not a silent pass.
 */
export async function checkFeeds(opts: FeedsCheckOptions): Promise<FeedCheck[]> {
  const env = opts.env ?? process.env;
  const credentialsFor = opts.credentialsFor ?? ((feed) => deploymentValues(env, feed));
  const known = regionFiles(opts.feedsDir);
  // A domain directory (`feeds/hazards`) stands for every region file in it.
  const domainDirs = new Set(INGEST_DOMAINS.map((d) => path.resolve(opts.feedsDir, d.id)));
  const files = opts.files?.flatMap((f) =>
    domainDirs.has(path.resolve(f))
      ? [...known].filter((k) => path.dirname(k) === path.resolve(f))
      : [f],
  );
  const stray = (files ?? []).filter((f) => !known.has(path.resolve(f)));
  if (stray.length > 0) {
    throw new Error(`not a region file of ${opts.feedsDir}: ${stray.join(", ")}`);
  }
  const catalog = loadCatalog(INGEST_DOMAINS, opts.feedsDir);
  const wanted = files ? new Set(files.map((f) => path.resolve(f))) : undefined;
  const feeds = [...catalog.feeds, ...catalog.disabled].filter(
    (feed) => !wanted || wanted.has(path.resolve(feed.file)),
  );
  const guard = guardOptionsFromEnv();
  // As the service polls it: an endpoint's `timeoutSec` lengthens the limit, never shortens it.
  const fetchFor = (timeoutSec = 0): FetchFn =>
    opts.fetch ??
    guardedFetch(undefined, {
      ...guard,
      timeoutMs: Math.max(guard.timeoutMs, timeoutSec * 1000),
    });
  const timeoutMs = opts.feedTimeoutMs ?? FEED_TIMEOUT_MS;
  const results = new Map<CatalogFeed, FeedCheck>();
  opts.onProgress?.({ kind: "plan", feeds });
  const byPublisher = new Map<string, CatalogFeed[]>();
  for (const feed of feeds) {
    const own = byPublisher.get(feed.operator);
    if (own) own.push(feed);
    else byPublisher.set(feed.operator, [feed]);
  }
  const queues = [...byPublisher.values()];
  const next = async (): Promise<void> => {
    for (let queue = queues.shift(); queue !== undefined; queue = queues.shift()) {
      for (const feed of queue) {
        const result = await withinTime(feed, timeoutMs, fetchFor, (limited) =>
          checkFeed(feed, limited, credentialsFor, opts.keylessOnly),
        );
        results.set(feed, result);
        opts.onProgress?.({ kind: "result", feed, result });
      }
    }
  };
  await Promise.all(Array.from({ length: PUBLISHERS_AT_ONCE }, next));
  return feeds.flatMap((feed) => results.get(feed) ?? []);
}

/** A feed's check, or after `timeoutMs` a warning that it did not finish; it sends nothing more then. */
async function withinTime(
  feed: CatalogFeed,
  timeoutMs: number,
  fetchFor: (timeoutSec?: number) => FetchFn,
  check: (fetchFor: (timeoutSec?: number) => FetchFn) => Promise<FeedCheck>,
): Promise<FeedCheck> {
  const over = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<FeedCheck>((resolve) => {
    timer = setTimeout(() => {
      const message = `not finished after ${timeoutMs / 1000} s: what it answered so far was not assessed`;
      over.abort(new Error(message));
      resolve({ feed, feedId: feed.id, level: "warning", message });
    }, timeoutMs);
  });
  const limited = (timeoutSec?: number): FetchFn => {
    const send = fetchFor(timeoutSec);
    return (input, init) => {
      over.signal.throwIfAborted();
      const signal = init?.signal ? AbortSignal.any([init.signal, over.signal]) : over.signal;
      return send(input, { ...init, signal });
    };
  };
  try {
    return await Promise.race([check(limited), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** One result as a line, or as a GitHub annotation on the region file. */
function formatResult(r: FeedCheck, annotate: boolean): string {
  const counts = [
    `${r.records ?? 0} records`,
    ...(r.rejected !== undefined ? [`${r.rejected} rejected`] : []),
    ...Object.entries(r.skipped ?? {}).map(([reason, count]) => `${count} skipped (${reason})`),
    ...(r.terminal !== undefined ? [`${r.terminal} terminal`] : []),
    ...(r.bytes !== undefined ? [`${r.bytes} bytes`] : []),
    ...(r.parseMs !== undefined ? [`parsed in ${r.parseMs} ms`] : []),
  ].join(", ");
  const detail =
    r.message === undefined
      ? counts
      : r.records === undefined
        ? r.message
        : `${r.message} (${counts})`;
  if (annotate && (r.level === "error" || r.level === "warning")) {
    const file = path.relative(process.cwd(), r.feed.file);
    return `::${r.level} file=${file}::${r.feedId}: ${detail}`;
  }
  return `${r.level.padEnd(8)} ${r.feedId}: ${detail}`;
}

/**
 * `feeds:check [files…] [--keyless] [--report <path>] [--result <path>]`: checks the feeds of the given
 * region files (every file when none is given) and returns the exit code, 1 on
 * a catalogue, parse or format error or a file that is no region file, 2 on a
 * usage error. Reports include completion/coverage and retain failing-feed diagnostics;
 * `--result` writes machine evidence. A failing-feed report also sets the legacy `found` output.
 */
export async function runFeedsCheck(
  argv: readonly string[],
  deps: Partial<FeedsCheckOptions> = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const files: string[] = [];
  let report: string | undefined;
  let resultFile: string | undefined;
  let keylessOnly = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--keyless") {
      keylessOnly = true;
      continue;
    }
    if (argv[i] !== "--report" && argv[i] !== "--result") {
      files.push(argv[i] as string);
      continue;
    }
    const option = argv[i];
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) {
      console.error("usage: feeds:check [files…] [--keyless] [--report <path>] [--result <path>]");
      return 2;
    }
    if (option === "--report") report = value;
    else resultFile = value;
  }
  if (report && resultFile && path.resolve(report) === path.resolve(resultFile)) {
    console.error("report and result paths must differ");
    return 2;
  }

  const startedAt = new Date().toISOString();
  const annotate = env["GITHUB_ACTIONS"] === "true";
  const results: FeedCheck[] = [];
  let planned: CatalogFeed[] | undefined;
  let checksComplete = false;
  let failureStage: "catalogue" | "checker" | "report" | null = null;
  try {
    await checkFeeds({
      feedsDir: deps.feedsDir ?? FEEDS_DIR,
      ...(files.length > 0 ? { files } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      env,
      ...(deps.credentialsFor ? { credentialsFor: deps.credentialsFor } : {}),
      ...(deps.feedTimeoutMs ? { feedTimeoutMs: deps.feedTimeoutMs } : {}),
      keylessOnly,
      onProgress: (event) => {
        if (event.kind === "plan") planned = event.feeds;
        else {
          results.push(event.result);
          // Of a run that is cut short, this is what is left to see.
          const sinceSec = Math.round((Date.now() - Date.parse(startedAt)) / 1000);
          console.log(
            `[${results.length}/${planned?.length}] ${event.feed.id} done, ${sinceSec} s in`,
          );
        }
      },
    });
    checksComplete = true;
  } catch (err) {
    console.error(`error    ${errorText(err)}`);
    failureStage = planned ? "checker" : "catalogue";
  }

  const order = new Map(planned?.map((feed, i) => [feed.id, i]));
  results.sort((a, b) => (order.get(a.feedId) ?? 0) - (order.get(b.feedId) ?? 0));
  for (const result of results) console.log(formatResult(result, annotate));
  const count = (level: FeedCheck["level"]) => results.filter((r) => r.level === level).length;
  console.log(
    `feeds:check: ${count("ok")} ok, ${count("warning")} warning(s), ${count("error")} error(s), ${count("skipped")} skipped`,
  );

  const failures: FeedFailure[] = results.flatMap((r) =>
    r.level === "error" || r.level === "warning"
      ? [{ feed: r.feed, level: r.level, ...(r.message ? { message: r.message } : {}) }]
      : [],
  );
  const value = (key: string, pattern: RegExp) => {
    const text = env[key];
    return text && pattern.test(text) ? text : null;
  };
  const context = {
    sourceSha: value("GITHUB_SHA", /^[a-f0-9]{40}$/),
    repository: value("GITHUB_REPOSITORY", /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    runId: value("GITHUB_RUN_ID", /^[1-9]\d*$/),
    runAttempt: value("GITHUB_RUN_ATTEMPT", /^[1-9]\d*$/),
  };
  const coverage = {
    planned: planned?.length ?? null,
    completed: results.length,
    checked: results.filter((r) => r.level !== "skipped").length,
    skipped: {
      keyed: results.filter((r) => r.skipReason === "keyed").length,
      disabled: results.filter((r) => r.skipReason === "disabled").length,
      unprobed: results.filter((r) => r.skipReason === "unprobed").length,
      configuration: results.filter((r) => r.skipReason === "configuration").length,
    },
    onDemandProbes: results.filter((r) => r.level !== "skipped" && r.feed.onDemand).length,
  };
  const outcomes = {
    ok: count("ok"),
    warning: count("warning"),
    error: count("error"),
    skipped: count("skipped"),
  };
  const applicableComplete =
    checksComplete &&
    coverage.planned === coverage.completed &&
    coverage.skipped.configuration === 0;
  const providerOutcome = !checksComplete
    ? "unknown"
    : failures.length
      ? "unhealthy"
      : coverage.checked > 0
        ? "healthy"
        : "not-assessed";
  const checkedAt = new Date().toISOString();
  let reportComplete = report === undefined;
  let reportSha256: string | null = null;
  if (report !== undefined) {
    const header = [
      "<!-- openconditions:feed-liveness:v1 -->",
      keylessOnly ? "# Keyless feed liveness evidence" : "# Feed liveness evidence",
      "",
      `Source SHA: \`${context.sourceSha ?? "unavailable"}\`. Repository: \`${context.repository ?? "unavailable"}\`. Run: ${context.runId ?? "unavailable"}; attempt: ${context.runAttempt ?? "unavailable"}.`,
      "",
      `Started: ${startedAt}. Checked: ${checkedAt}. Checker execution: ${checksComplete ? "complete" : "INCOMPLETE"}. Applicable coverage: ${applicableComplete ? "complete within the selected scope" : "PARTIAL/UNKNOWN"}. Selection: ${files.length ? "selected files" : "whole catalogue"}. Provider outcome among checked feeds: ${providerOutcome}.`,
      "",
      `Coverage: ${coverage.completed}/${coverage.planned ?? "unknown"} outcomes; ${coverage.checked} checked; ${coverage.skipped.keyed} keyed, ${coverage.skipped.disabled} disabled, ${coverage.skipped.unprobed} deliberately unprobed and ${coverage.skipped.configuration} configuration skips. On-demand feeds use only their configured probe cell (${coverage.onDemandProbes} checked).`,
      "",
      `${keylessOnly ? "Keyed and skipped feeds were not assessed." : "Configured credentials were permitted; skipped feeds were not assessed."} No automatic issue state change is performed. A healthy applicable run permits maintainer review of an earlier report against the checked IDs and scope; it does not prove recovery of disabled, removed or untested feeds.`,
      "",
      ...(!applicableComplete
        ? [
            "This is incomplete/partial evidence and must not replace a complete monitoring report.",
            "",
          ]
        : []),
      ...(failures.length
        ? [renderReport(failures)]
        : ["No failing feed outcomes were recorded in the completed portion of this check.", ""]),
    ].join("\n");
    try {
      await mkdir(path.dirname(report), { recursive: true });
      await writeFile(report, header, "utf8");
      reportSha256 = createHash("sha256").update(header).digest("hex");
      reportComplete = true;
      if (failures.length > 0 && env["GITHUB_OUTPUT"])
        await appendFile(env["GITHUB_OUTPUT"], "found=true\n");
    } catch (err) {
      console.error(`error    report: ${errorText(err)}`);
      failureStage ??= "report";
    }
  }
  const complete = checksComplete && reportComplete && failureStage === null;
  if (resultFile) {
    const receipt = {
      version: 1,
      context,
      startedAt,
      checkedAt,
      finishedAt: new Date().toISOString(),
      selection: files.length ? "selected" : "catalogue",
      keylessOnly,
      complete,
      checksComplete,
      reportComplete,
      failureStage,
      applicableComplete,
      providerOutcome,
      coverage,
      outcomes,
      reportSha256,
      recoveryReview:
        complete && applicableComplete && files.length === 0 && providerOutcome === "healthy",
      results: results.map((r) => ({
        feedId: r.feedId,
        level: r.level,
        ...(r.skipReason ? { skipReason: r.skipReason } : {}),
      })),
    };
    try {
      await mkdir(path.dirname(resultFile), { recursive: true });
      await writeFile(resultFile, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    } catch (err) {
      console.error(`error    result: ${errorText(err)}`);
      return 1;
    }
  }
  return !complete || count("error") > 0 ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // A paced feed waits for its turn on timers that never hold a stopping
  // service open; this check has nothing else running, so it holds the
  // process open itself until every feed is checked.
  const keepAlive = setInterval(() => {}, 60_000);
  try {
    process.exitCode = await runFeedsCheck(process.argv.slice(2));
  } finally {
    clearInterval(keepAlive);
  }
}
