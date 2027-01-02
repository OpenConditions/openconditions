import { randomBytes } from "node:crypto";
import {
  canonicalFeatureRecord,
  type ExpandedFeature,
  type QueryRunner,
  readExit,
  readOwnRecord,
  readReceivedRecord,
  recordMayTake,
  recordWithheld,
  type Scope,
  type SourceExit,
} from "@openconditions/core";
import {
  type CanonicalFeature,
  type RevisionedClass,
  SecretsKey,
} from "@openconditions/core/server";
import {
  type Catalog,
  type CrowdCredit,
  type EgressRecord,
  type ImpersonationClient,
  type LookupFn,
  publicRecords,
  withoutReporter,
} from "@openconditions/ingest-framework";
import { featureSubjectKey, parseRecordId, type Registry } from "@openconditions/model";
import type { FeedInfo } from "@openconditions/publishers";
import type { FastifyReply, FastifyRequest } from "fastify";
import type postgres from "postgres";
import type { z } from "zod";
import type { WorkAuthority } from "../authority/lease.js";
import { aside } from "../client-bounds.js";
import type { CredentialGap, CredentialSource } from "../credentials/source.js";
import type { ImporterRunner } from "../importers/runner.js";
import { isInteractive, type ReadAccess } from "../on-demand/access.js";
import type { DemandBudget } from "../on-demand/budget.js";
import {
  type ExpiredFeature,
  type OnDemandCoverage,
  type ReadThroughDeps,
  type ReadThroughQuery,
  readThrough,
} from "../on-demand/read-through.js";
import { ReadAllowance, runner } from "../query-runner.js";
import { clientKey } from "../rate-limit.js";
import type { InFlight } from "../shutdown.js";
import { readBytes } from "./bounds.js";
import {
  type FeatureListQuery,
  type LatestObservationQuery,
  queryError,
  type StreamQuery,
} from "./query.js";
import { scopeOf } from "./scope.js";
import { sealedCursors } from "./sealed-cursor.js";

export type Rec = Record<string, unknown>;

export const FEED_INFO: FeedInfo = {
  attribution: "OpenConditions",
  url: "https://openconditions.org",
  license: "mixed (per source)",
};

/** The distinct licences of `records`, for `X-Data-License`. */
export type LicensedProvenance = {
  attribution: { license: string };
  upstream?: readonly { license?: string; source?: LicensedProvenance }[];
  mergedSources?: readonly LicensedProvenance[];
};

export function addLicenses(licenses: Set<string>, p: LicensedProvenance): void {
  licenses.add(p.attribution.license);
  for (const upstream of p.upstream ?? []) {
    if (upstream.license) licenses.add(upstream.license);
    if (upstream.source) addLicenses(licenses, upstream.source);
  }
  for (const merged of p.mergedSources ?? []) addLicenses(licenses, merged);
}

export function licensesOf(records: readonly Rec[], incomplete = false): string {
  const licenses = new Set<string>(incomplete ? ["NOASSERTION"] : []);
  for (const r of records) addLicenses(licenses, r["provenance"] as LicensedProvenance);
  return licenses.size > 0 ? [...licenses].sort().join(", ") : "none";
}

/** The reader filters a collection or stream query names. */
export function filtersOf(q: Omit<StreamQuery, "class" | "minSeverity"> & Partial<StreamQuery>) {
  return {
    ...(q.bbox ? { bbox: q.bbox } : {}),
    ...(q.kind ? { kinds: q.kind } : {}),
    ...(q.excludeKind ? { excludeKinds: q.excludeKind } : {}),
    ...(q.type ? { types: q.type } : {}),
    ...(q.domain ? { domain: q.domain } : {}),
    ...(q.source ? { sources: q.source } : {}),
    ...(q.origin ? { origins: q.origin } : {}),
    ...(q.minSeverity ? { minSeverity: q.minSeverity } : {}),
  };
}

/**
 * Records as the egress serves them in `scope`: in the public scope records
 * whose licence is not public are withheld; in every scope a crowd
 * reporter's key is stripped. A withheld source's records are left out
 * by the reader, or by `servable` for a single record.
 */
export function egress(records: readonly Rec[], scope: Scope): Rec[] {
  const egressRecords = records as unknown as EgressRecord[];
  return (scope === "operator"
    ? egressRecords.map(withoutReporter)
    : publicRecords(egressRecords)) as unknown as Rec[];
}

/**
 * A cluster's canonical feature as the egress serves it, and the members it
 * is built from: the ones it may serve only, so a withheld member lends it
 * neither components, credit, readings nor offers. Undefined when every
 * member is withheld.
 */
export function canonicalEgress(
  cluster: CanonicalFeature,
  members: readonly Rec[],
  scope: Scope,
): { record: Rec; feature: ExpandedFeature } | undefined {
  const served = egress(members, scope);
  const [record] = egress(
    [canonicalFeatureRecord(cluster, served)].filter((r) => r !== undefined),
    scope,
  );
  return record === undefined
    ? undefined
    : {
        record,
        feature: {
          id: record["id"] as string,
          memberIds: served.map((m) => m["id"] as string),
          components: cluster.components,
        },
      };
}

/** How the JSON collections read on-demand sources through; without it they read storage only. */
interface OnDemandReads {
  /** The catalogue whose on-demand feeds a bbox read may fetch. */
  catalog: Pick<Catalog, "feeds">;
  /** undici's fetch in production: the egress guard pins its sockets. */
  fetch: typeof fetch;
  /** How long a read waits for its fetches (`OPENCONDITIONS_ON_DEMAND_DEADLINE_MS`). */
  deadlineMs: number;
  /** The instance on-demand records are written as. */
  instanceId: string;
  /** The role the cells are fetched under: a process that does not hold it answers from storage. */
  authority: WorkAuthority;
  /** Where a cell's fetch reads its source's credentials. */
  credentialSource?: CredentialSource;
  /** Why sources, by id, have none to go by now; they are not asked. */
  readonly unprovided?: ReadonlyMap<string, CredentialGap>;
  /** What decodes the answers; defaults to the process's own runner. */
  importers?: ImporterRunner;
  /** Overrides the DNS resolver of the egress guard; tests only. */
  lookup?: LookupFn;
  /** Replaces the impersonating client of an `impersonate` endpoint; tests only. */
  impersonation?: ImpersonationClient;
  /** Tracks each cell fetch, so shutdown waits for one a read left running. */
  inFlight?: Pick<InFlight, "track">;
  /** What all reads together may ask of publishers; absent, each is bounded by itself alone. */
  demand?: DemandBudget;
  /** See {@link ReadThroughDeps}. */
  databaseTurns?: ReadThroughDeps["databaseTurns"];
  held?: ReadThroughDeps["held"];
  storage?: ReadThroughDeps["storage"];
}

export interface ApiRoutesDeps {
  registry: Registry;
  /** The instance's own, for the places in cursors nobody may read; default one of this process. */
  secretsKey?: SecretsKey;
  streamPollMs?: number;
  streamMaxConnections?: number;
  /** The most situations a live stream follows; default 20,000. */
  streamMaxSituations?: number;
  /** The clock an absent `at` and the series retention read; default the system clock. */
  now?: () => Date;
  /** How long requests of one scope share the counts of `/coverage`; default half a minute. */
  coverageMaxAgeMs?: number;
  /** Absent, no read fetches on-demand sources. */
  onDemand?: OnDemandReads;
  /** The catalogue `/sources` lists; absent, the list is empty. */
  catalog?: Pick<Catalog, "sources">;
  /** The crowd credit `/sources` states; absent, it states none. */
  crowd?: CrowdCredit;
}

/**
 * The response headers and body fields a read-through adds. An answer with
 * on-demand records is not cached: what it lacks may land within seconds, and what
 * it has expires with its cell or goes when its source is withdrawn.
 */
export function withCoverage(reply: FastifyReply, coverage: OnDemandCoverage | undefined) {
  if (coverage === undefined) return {};
  reply.header("Cache-Control", "no-store");
  return { coverage };
}

/** What a feature read expands, from its `expand` list. */
export const expansionsOf = (expand: readonly string[] | undefined) => new Set(expand ?? []);

export const sourceIdOf = (record: Rec) => (record["provenance"] as Rec)["sourceId"] as string;

/**
 * Whether a stored record is current at `at` by the listings' rule: its
 * expiry, when it has one, has not passed. A record past it is not served
 * even before the sweep removes it.
 */
export function currentAt(record: Rec, at: Date): boolean {
  const expiresAt = (record["freshness"] as Rec | undefined)?.["expiresAt"];
  return typeof expiresAt !== "string" || Date.parse(expiresAt) > at.getTime();
}

/** The first position of a record's geometry, `[lon, lat]`; undefined without one. */
export function pointOf(record: Rec): [number, number] | undefined {
  const geometry = (record["location"] as Rec | undefined)?.["geometry"] as Rec | undefined;
  let coordinates: unknown = geometry?.["coordinates"];
  while (Array.isArray(coordinates) && Array.isArray(coordinates[0])) coordinates = coordinates[0];
  if (!Array.isArray(coordinates)) return undefined;
  const [lon, lat] = coordinates as unknown[];
  return typeof lon === "number" && typeof lat === "number" ? [lon, lat] : undefined;
}

/**
 * The subject key a series query names: a subject key as given, or a record
 * id (`oc:feature:…`) as its subject key, with the component appended.
 */
export function subjectKeyOf(subject: string, component: string | undefined): string {
  const parts = parseRecordId(subject);
  if (parts?.class === "feature") return featureSubjectKey(subject, component);
  const key = parts === null ? subject : `${parts.class}:${subject}`;
  return component === undefined ? key : `${key}#${component}`;
}

/**
 * Links the next page of an XML collection, which has no body field for it:
 * the request's own query with the cursor replaced.
 */
export function linkNext(reply: FastifyReply, url: string, next: string | null): void {
  if (next === null) return;
  const [path, query = ""] = url.split("?", 2) as [string, string?];
  const kept = query.split("&").filter((p) => p !== "" && !p.startsWith("cursor="));
  kept.push(`cursor=${encodeURIComponent(next)}`);
  reply.header("Link", `<${path}?${kept.join("&")}>; rel="next"`);
}

/**
 * Parses `value` with `schema`, or answers 400 with the issues and returns
 * undefined.
 */
export function parse<S extends z.ZodType>(
  schema: S,
  value: unknown,
  reply: FastifyReply,
): z.output<S> | undefined {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  void reply.status(400).send(queryError(result.error));
  return undefined;
}

/** Pass the parsed query intact so no route drops an acquisition restriction. */
type OnDemandRequest = Partial<FeatureListQuery & LatestObservationQuery>;
type Target = ReadThroughQuery["class"] | readonly ExpiredFeature[];

/** Shared database, clock, scope, and on-demand read helpers for all record API route groups. */
export interface ApiContext {
  sql: postgres.Sql;
  db: QueryRunner;
  deps: ApiRoutesDeps;
  now: () => Date;
  readOnDemand: (
    req: FastifyRequest,
    q: OnDemandRequest,
    target: Target,
  ) => Promise<OnDemandCoverage | undefined>;
  servable: ApiReader["servable"];
  snapshot<T>(read: (reader: ApiReader) => Promise<T>): Promise<T>;
  /** What of a cursor a reader may see; each list gives its own out through it. */
  cursors: ReturnType<typeof sealedCursors>;
}

/** All parts of one response see the same local and received origins. */
export interface ApiReader {
  sql: postgres.Sql | postgres.TransactionSql;
  db: QueryRunner;
  servable: (records: readonly Rec[], scope: Scope, opts?: { past?: boolean }) => Promise<Rec[]>;
  withheldFeatures: (featureIds: readonly string[], scope: Scope) => Promise<Set<string>>;
  readCurrent: (
    cls: RevisionedClass,
    id: string,
    at: Date,
    scope: Scope,
  ) => Promise<Rec | undefined>;
}

export function createApiContext(sql: postgres.Sql, deps: ApiRoutesDeps): ApiContext {
  const { db, servable } = recordReader(sql);
  const now = deps.now ?? (() => new Date());

  /** A failed refresh never blocks the stored read. Report its coverage as incomplete. */
  async function readOnDemand(
    req: FastifyRequest,
    q: OnDemandRequest,
    target: Target,
  ): Promise<OnDemandCoverage | undefined> {
    const reads = deps.onDemand;
    if (!reads || req.method !== "GET") return undefined;
    const access: ReadAccess = {
      scope: scopeOf(req),
      acquisition: q.acquisition,
      acquireSource: q.acquireSource,
      sources: q.source,
      origins: q.origin,
      at: q.at,
      since: q.since,
      cursor: q.cursor,
    };
    if (!isInteractive(access)) return undefined;
    const area =
      typeof target !== "string"
        ? { expired: target }
        : q.bbox && {
            bbox: q.bbox,
            class: target,
            ...(q.kind ? { kinds: q.kind } : {}),
            ...(q.property ? { properties: q.property } : {}),
            ...(q.domain ? { domain: q.domain } : {}),
          };
    if (!area) return undefined;
    try {
      return await aside(req, () =>
        readThrough(
          sql,
          reads.catalog,
          { ...access, ...area },
          {
            fetch: reads.fetch,
            now,
            deadlineMs: reads.deadlineMs,
            authority: reads.authority,
            registry: deps.registry,
            instanceId: reads.instanceId,
            ...(reads.credentialSource ? { credentialSource: reads.credentialSource } : {}),
            ...(reads.unprovided ? { unprovided: reads.unprovided } : {}),
            ...(reads.importers ? { importers: reads.importers } : {}),
            ...(reads.lookup ? { lookup: reads.lookup } : {}),
            ...(reads.impersonation ? { impersonation: reads.impersonation } : {}),
            ...(reads.inFlight ? { inFlight: reads.inFlight } : {}),
            ...(reads.databaseTurns ? { databaseTurns: reads.databaseTurns } : {}),
            ...(reads.held ? { held: reads.held } : {}),
            ...(reads.storage ? { storage: reads.storage } : {}),
            ...(reads.demand
              ? {
                  demand: {
                    budget: reads.demand,
                    caller: clientKey(req),
                  },
                }
              : {}),
          },
        ),
      );
    } catch (err) {
      req.log.error(err, "[on-demand] read-through failed");
      return { partial: true, sources: [] };
    }
  }

  // Acquire on demand before opening this transaction. Never hold the
  // snapshot across a provider request or while writing to a client.
  async function snapshot<T>(read: (reader: ApiReader) => Promise<T>): Promise<T> {
    const result = await sql.begin("isolation level repeatable read read only", async (tx) => ({
      value: await read(recordReader(tx)),
    }));
    return result.value;
  }
  const cursors = sealedCursors(
    deps.secretsKey ?? SecretsKey.parse(randomBytes(32).toString("hex")),
  );
  return { sql, db, deps, now, readOnDemand, servable, snapshot, cursors };
}

function recordReader(sql: ApiReader["sql"]): ApiReader {
  const db = runner(sql, () => new ReadAllowance(readBytes()));

  /**
   * The single records `scope` may see, before the licence egress: none of a
   * source withheld from it, as the list readers leave them out, and with
   * `past` none of a source whose past states may not be kept. Read from
   * `conditions.source`, which an inactive source stays in; a peer's or the
   * crowd's source, which it does not hold, is not withheld.
   */
  async function servable(
    records: readonly Rec[],
    scope: Scope,
    { past = false }: { past?: boolean } = {},
  ): Promise<Rec[]> {
    if (records.length === 0) return [];
    const rows = await sql<{ id: string; withheld: SourceExit[] }[]>`
      SELECT id, withheld FROM conditions.source
       WHERE id = ANY(${[...new Set(records.map(sourceIdOf))]}::text[])
         AND cardinality(withheld) > 0`;
    const withheld = new Map(rows.map((r) => [r.id, r.withheld]));
    return records.filter((r) => {
      const exits = withheld.get(sourceIdOf(r)) ?? [];
      const origin = (r["provenance"] as Rec)["origin"];
      return !recordWithheld(exits, origin, readExit(scope)) && !(past && exits.includes("keep"));
    });
  }

  /**
   * The ids of `featureIds` that `scope` is not served: those of a source
   * withheld from it or read from a peer.
   */
  async function withheldFeatures(
    featureIds: readonly string[],
    scope: Scope,
  ): Promise<Set<string>> {
    if (featureIds.length === 0) return new Set();
    const rows = await sql<{ id: string }[]>`
      SELECT f.id FROM conditions.feature f
       WHERE f.id = ANY(${[...featureIds]}::text[])
         AND (NOT (${sql.unsafe(recordMayTake("f", readExit(scope)))})
              OR conditions.source_is_received(f.source_id))`;
    return new Set(rows.map((r) => r.id));
  }

  /**
   * A record by its id from whoever its source is read from: this instance's
   * own while its polls carry it, ended or not, or else one a peer sent that
   * holds at `at`.
   */
  async function readCurrent(
    cls: RevisionedClass,
    id: string,
    at: Date,
    scope: Scope,
  ): Promise<Rec | undefined> {
    return (await readOwnRecord(db, cls, id, at)) ?? readReceivedRecord(db, cls, id, at, scope);
  }

  return { sql, db, servable, withheldFeatures, readCurrent };
}
