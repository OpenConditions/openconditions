import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { coreLog } from "@openconditions/core/server";
import {
  type Catalog,
  type CredentialValues,
  createFetchState,
  type FeedEndpoint,
  feedSecretValues,
  fetchEndpoint,
  type RecordDraft,
  redactSecrets,
  redactUrl,
  resolveAttribution,
} from "@openconditions/ingest-framework";
import { isVehicleSpecific, situationEffects } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { deploymentValues } from "../credentials/deployment.js";
import { domainOf, loadCheckoutCatalog, slotOf } from "../domains.js";
import { interpretWith } from "../importers/auxiliary.js";
import { importers } from "../importers/installed.js";
import { parseMainPayloads } from "../pipeline/parse.js";
import { stampAttribution } from "../pipeline/publish.js";
import { resolveOpenLr } from "../pipeline/resolve.js";
import { type RestrictionTally, tallyRestrictions } from "../pipeline/restriction-tally.js";
import { withCommandWork } from "./command-work.js";

/**
 * A finite, operator-run smoke check for the restriction path.
 *
 * It reuses the real descriptor, the real guarded acquisition, the real parser
 * and the real registry validation — nothing here re-implements a step it is
 * meant to verify. It performs exactly one complete acquisition per
 * invocation, starts no scheduler, and never loops.
 *
 * A missing restriction kind is reported as "not observed", not as a failure:
 * the pinned fixtures are the deterministic coverage gate. A transport,
 * schema or validation failure IS a failure and exits nonzero.
 */

const SMOKE_SOURCE_IDS = ["fi-digitraffic-events", "nl-ndw-events"] as const;
type SmokeSourceId = (typeof SMOKE_SOURCE_IDS)[number];

export interface RunRestrictionSmokeOptions {
  sourceId: SmokeSourceId;
  outputDir: string;
  /** Disposable mode runs the full storage/binding path locally. */
  database?: "disposable";
  /** Reviewed frozen spine JSON, required by disposable mode. */
  spineFile?: string;
}

export interface RunRestrictionSmokeDeps {
  /** The guarded fetch of admitted work; every request of the run goes through it. */
  fetch: typeof fetch;
  now?: () => string;
  /** The catalogue its source is in; default the checkout's. */
  catalog?: Pick<Catalog, "feeds">;
  /** What its source is asked with; default what the environment provisions. */
  credentials?: CredentialValues;
}

interface RequestRecord {
  url: string;
  status: number;
  etag: string | null;
  lastModified: string | null;
  contentType: string | null;
  bytes: number | null;
}

export interface RestrictionSmokeReport {
  sourceId: string;
  /** The descriptor's declared parser format, so a silent format swap is visible. */
  sourceFormat: string;
  mode: "validation-only" | "disposable-database";
  checkedAt: string;
  /** The source's own freshness window, never a shared default. */
  freshnessWindowSec: number | null;
  feedUrls: string[];
  requests: RequestRecord[];
  snapshot: {
    inputCount: number;
    uniqueCount: number;
    duplicates: number;
    accepted: number;
    terminal: number;
    unlocatable: number;
    situations: number;
  };
  restrictions: RestrictionTally;
  provenance: {
    sourceUpdatedAt: string | null;
    recordId: string | null;
    recordVersion: string | null;
    publisher: string | null;
    license: string | null;
    licenseUrl: string | null;
    termsUrl: string | null;
    rightsReviewedAt: string | null;
  };
  notes: string[];
}

/** Fields that must never reach a shared smoke report. */
const REDACTED_SOURCE_FIELDS = ["contact", "additionalInformation", "sender"];

function redact(value: unknown, depth = 0): unknown {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => redact(entry, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (REDACTED_SOURCE_FIELDS.includes(key)) continue;
    out[key] = redact(entry, depth + 1);
  }
  return out;
}

/** The situations as a GeoJSON FeatureCollection, for an operator to look at. */
function displayOf(situations: readonly RecordDraft[]) {
  return {
    type: "FeatureCollection",
    features: situations.map((situation) => {
      const location = situation["location"] as { geometry?: unknown } | undefined;
      return {
        type: "Feature",
        id: situation["id"],
        geometry: location?.geometry ?? null,
        properties: redact(situation),
      };
    }),
  };
}

/** The URL templates of an endpoint as written (credentials stay `${field}`). */
function feedUrlsOf(endpoint: FeedEndpoint | undefined): string[] {
  if (!endpoint) return [];
  return endpoint.urls ? [...endpoint.urls] : endpoint.url ? [endpoint.url] : [];
}

/** Record each response's validators without buffering its body twice. */
function recordingFetch(
  inner: typeof fetch,
  into: RequestRecord[],
  safeUrl: (url: string) => string,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const response = await inner(input, init);
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const length = response.headers.get("content-length");
    into.push({
      url: safeUrl(url),
      status: response.status,
      etag: response.headers.get("etag"),
      lastModified: response.headers.get("last-modified"),
      contentType: response.headers.get("content-type"),
      bytes: length === null ? null : Number(length),
    });
    return response;
  }) as typeof fetch;
}

function smokeFeed(id: string, catalog: Pick<Catalog, "feeds"> = loadCheckoutCatalog()) {
  const feed = catalog.feeds.find((candidate) => candidate.id === id);
  if (!feed) throw new Error(`smoke: restriction smoke source not configured`);
  return feed;
}

/**
 * Acquire and parse one snapshot, validate every situation against the
 * registry, and report what its vehicle-specific effects say. Throws on any
 * failure that is not an honest empty observation.
 */
export async function runRestrictionSmoke(
  options: RunRestrictionSmokeOptions,
  deps: RunRestrictionSmokeDeps,
): Promise<RestrictionSmokeReport> {
  // Sources whose restriction normalization has been verified against a
  // reviewed capture. Anything else would produce a report whose numbers nobody
  // has checked, so it is refused rather than run.
  if (!(SMOKE_SOURCE_IDS as readonly string[]).includes(options.sourceId)) {
    throw new Error(`smoke: unsupported restriction smoke source ${options.sourceId}`);
  }
  if (!options.outputDir || options.outputDir.trim() === "") {
    throw new Error("smoke: an output directory is required");
  }
  const feed = smokeFeed(options.sourceId, deps.catalog);
  const checkedAt = (deps.now ?? (() => new Date().toISOString()))();
  if (!Number.isFinite(Date.parse(checkedAt))) throw new Error("smoke: invalid checked time");

  await mkdir(options.outputDir, { recursive: true });

  const requests: RequestRecord[] = [];
  const credentials = deps.credentials ?? deploymentValues(process.env, feed);
  const secrets = feedSecretValues(feed, credentials);
  const safeUrl = (url: string) => redactSecrets(redactUrl(url), secrets);
  const recorded = recordingFetch(deps.fetch, requests, safeUrl);
  const acquired = await fetchEndpoint(feed, "main", recorded, {
    state: createFetchState(),
    credentials,
    slot: slotOf(feed),
    resolvers: domainOf(feed).resolvers,
    interpret: interpretWith(importers()),
  }).catch((error: unknown) => {
    let message = "smoke acquisition failed";
    try {
      message = error instanceof Error ? error.message : String(error);
    } catch {
      // An unprintable failure must still reject without exposing its original object.
    }
    throw new Error(redactSecrets(message, secrets));
  });
  if (acquired.status !== "fetched") {
    throw new Error(`smoke acquisition: ${acquired.status}`);
  }

  // The reader checks the completeness contract before it parses, so a
  // structurally truncated snapshot fails here rather than looking like a small feed.
  const { output: parsed, inspection } = await parseMainPayloads(feed, acquired.buffers, checkedAt);
  if (!inspection?.complete) throw new Error("smoke: source declares no complete snapshot");
  const accounting = parsed.records;
  if (!accounting) throw new Error("source lacks complete road snapshot reporting");
  // A poll publishes what it can read. Here every entry has to be, or the numbers say too little.
  const unread =
    accounting.uniqueCount - accounting.accepted - accounting.terminal - accounting.unlocatable;
  if (unread > 0) {
    throw new Error(`smoke: ${unread} of ${accounting.uniqueCount} records cannot be read`);
  }

  // No OpenLR client in smoke mode: unresolved references are reported as
  // unlocatable, never as successfully placed.
  const located = await resolveOpenLr(parsed.situations, null);
  const situations = located.resolved.map((draft) => stampAttribution(draft, feed));

  // Validation only: the smoke writes nothing, so it needs no instance id.
  const registry = productionRegistry();
  for (const situation of situations) {
    const checked = registry.validateDraft(situation);
    if (!checked.ok) {
      const issue = checked.issues[0];
      const detail = issue ? `${issue.path.join(".")}: ${issue.message}` : "validation failed";
      throw new Error(`smoke validation: ${String(situation["id"])}: ${detail}`);
    }
  }

  const restrictions = tallyRestrictions(situations);
  const first = situations.find((s) => situationEffects(s).some(isVehicleSpecific));
  const provenance = first?.["provenance"] as Record<string, unknown> | undefined;
  const notes: string[] = [];
  for (const kind of ["height:m", "width:m", "length:m", "gross_weight:kg"]) {
    if (restrictions.kinds[kind] === undefined)
      notes.push(`not observed in this snapshot: ${kind}`);
  }
  if (restrictions.situations === 0) {
    notes.push(
      "no restriction-bearing situation in this snapshot; frozen fixtures remain the gate",
    );
  }
  notes.push("validation-only run: nothing was written to a database");

  const result: RestrictionSmokeReport = {
    sourceId: feed.id,
    sourceFormat: feed.format,
    mode: "validation-only",
    checkedAt,
    freshnessWindowSec: feed.freshnessWindowSec,
    feedUrls: feedUrlsOf(feed.endpoints["main"]),
    requests,
    snapshot: {
      inputCount: accounting.inputCount,
      uniqueCount: accounting.uniqueCount,
      duplicates: accounting.duplicates,
      accepted: accounting.accepted,
      terminal: accounting.terminal,
      unlocatable: accounting.unlocatable + located.unlocatable.length,
      situations: situations.length,
    },
    restrictions,
    provenance: {
      sourceUpdatedAt: (provenance?.["sourceUpdatedAt"] as string | undefined) ?? null,
      recordId: (provenance?.["recordId"] as string | undefined) ?? null,
      recordVersion: (provenance?.["recordVersion"] as string | undefined) ?? null,
      publisher: resolveAttribution(feed.attribution, new Date()),
      license: feed.license,
      licenseUrl: feed.licenseUrl ?? null,
      termsUrl: feed.terms?.url ?? null,
      rightsReviewedAt: feed.terms?.reviewedAt ?? null,
    },
    notes,
  };

  await writeFile(
    join(options.outputDir, "report.json"),
    `${JSON.stringify(result, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    join(options.outputDir, "display.geojson"),
    `${JSON.stringify(displayOf(situations), null, 2)}\n`,
    "utf8",
  );
  return result;
}

function parseArgs(args: string[]): RunRestrictionSmokeOptions {
  const read = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args[index + 1];
  };
  const sourceId = read("--source");
  const outputDir = read("--output");
  if (!(SMOKE_SOURCE_IDS as readonly (string | undefined)[]).includes(sourceId)) {
    throw new Error(
      `usage: --source <${SMOKE_SOURCE_IDS.join("|")}> --output <dir> [--database disposable]`,
    );
  }
  if (!outputDir) throw new Error("usage: --source <id> --output <dir>");
  const database = read("--database");
  if (database !== undefined && database !== "disposable") {
    throw new Error("--database accepts only 'disposable'");
  }
  const spineFile = read("--spine");
  if (database === "disposable" && !spineFile) {
    throw new Error("--database disposable requires --spine <reviewed spine JSON>");
  }
  return {
    sourceId: sourceId as SmokeSourceId,
    outputDir,
    ...(database === "disposable" ? { database } : {}),
    ...(spineFile !== undefined ? { spineFile } : {}),
  };
}

export async function main(args: string[]): Promise<void> {
  const options = parseArgs(args);
  if (options.database === "disposable") {
    // Loaded lazily so the default path never pulls the container runtime into
    // the ops bundle. One requested smoke is one complete acquisition, so the
    // non-database path is not run first.
    const { runRestrictionSmokeWithDatabase } = await import(
      "./smoke-road-restrictions-database.integration.js"
    );
    const databaseReport = await runRestrictionSmokeWithDatabase(options);
    coreLog.info(
      `[smoke] ${databaseReport.sourceId}: published ${databaseReport.published} situation(s), ` +
        `bound ${databaseReport.bound}, ${databaseReport.restrictions.evidence} ` +
        `restriction-evidence effect(s) withheld from routing`,
    );
    for (const note of databaseReport.notes) coreLog.info(`[smoke] ${note}`);
    return;
  }
  const feed = smokeFeed(options.sourceId);
  const report = await withCommandWork("smoke-road-restrictions", (work) =>
    work(feed, async ({ fetch, credentials }) =>
      runRestrictionSmoke(options, { fetch, credentials: await credentials() }),
    ),
  );
  coreLog.info(
    `[smoke] ${report.sourceId}: ${report.snapshot.accepted} accepted, ` +
      `${report.snapshot.terminal} terminal, ${report.snapshot.unlocatable} unlocatable, ` +
      `${report.restrictions.effects} restriction effect(s) across ` +
      `${report.restrictions.situations} situation(s)`,
  );
  for (const note of report.notes) coreLog.info(`[smoke] ${note}`);
}
