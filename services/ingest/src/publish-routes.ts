import {
  CONTRIBUTOR_RECEIPT_VERSION,
  type Contributor,
  derivedExit,
  noneOfWithheld,
  type RoadConditionRoutingEvidence,
  readSegmentConditionRows,
  type Scope,
  type SegmentConditionRow,
} from "@openconditions/core";
import { type FeedBlock, type IngestRole, resolveInstanceId } from "@openconditions/core/server";
import {
  type Catalog,
  type CatalogFeed,
  type EffectiveRights,
  feedWithheld,
  isPublicLicense,
  resolveAttribution,
  type StandingPolicy,
} from "@openconditions/ingest-framework";
import type { GrantState, RoutingRights } from "@openconditions/model";
import {
  flowToSegmentSpeedCsv,
  type SegmentSpeedCsvRow,
  type SegmentSpeedRow,
  segmentConditionsToExclusions,
  segmentConditionsToJson,
  segmentsToGeoJSON,
} from "@openconditions/publishers";
import { RESOLVER_VERSION } from "@openconditions/road-network";
import {
  readInstanceRevision,
  readSourceStandings,
  type SourceStanding,
} from "@openconditions/storage";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type postgres from "postgres";
import type { AcquisitionPlan, FeedState, HeldUse } from "./acquisition/plan.js";
import type { ReviewChange, ReviewDescription } from "./acquisition/review.js";
import { readApprovals } from "./acquisition/stored.js";
import { readBytes } from "./api/bounds.js";
import { parseBbox } from "./api/query.js";
import { scopeOf } from "./api/scope.js";
import { type ProcessHolder, type RoleReport, readProcessHolders } from "./authority/lease.js";
import type { FeedRunStatus, FeedStatusStore } from "./feed-status.js";
import {
  type BindingMetrics,
  type BindingMetricsReader,
  createBindingMetricsReader,
} from "./pipeline/binding-metrics.js";
import { routingRightsOf } from "./pipeline/publish.js";
import {
  readSourceOperationalStatus,
  type SourceOperationalStatus,
  type SourceStatusReader,
} from "./pipeline/source-status.js";
import {
  readSpeedCoverage,
  type SpeedCoverage,
  speedScopeClause,
} from "./pipeline/speed-coverage.js";
import { MAX_SPEED_WAYS, speedWaysSql } from "./pipeline/speed-ways.js";
import { travelTimeRoutingFromEnv } from "./pipeline/travel-time-match.js";
import {
  readTravelTimeCoverage,
  type TravelTimeCoverage,
  travelTimeRowsSql,
} from "./pipeline/travel-time-speed.js";
import { ReadAllowance, runner } from "./query-runner.js";
import { type PendingPurge, pendingPurges } from "./raw/purge.js";

type Sql = postgres.Sql;

interface FeedGraphStatus {
  generation: string | null;
  status: "ready" | "partial" | "missing" | "unknown";
  regions: string[];
}
export type FeedGraphStatusReader = () => Promise<FeedGraphStatus>;

async function readFeedGraphStatus(sql: Sql): Promise<FeedGraphStatus> {
  const rows = await sql<{ generation: string; status: string; regions: unknown }[]>`
    SELECT generation, status, regions FROM conditions.road_graph_state WHERE singleton`;
  const row = rows[0];
  if (!row) return { generation: null, status: "missing", regions: [] };
  const raw = Array.isArray(row.regions) ? row.regions : [];
  const regions = raw
    .map((region) =>
      typeof region === "string"
        ? region
        : region &&
            typeof region === "object" &&
            typeof (region as { id?: unknown }).id === "string"
          ? (region as { id: string }).id
          : null,
    )
    .filter((region): region is string => region != null);
  return {
    generation: row.generation,
    status: row.status === "ready" && regions.length > 0 ? "ready" : "partial",
    regions,
  };
}

function fullIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/** Routing rights with the review instant as a full ISO timestamp. */
function routingRights(rights: RoutingRights | null | undefined): RoutingRights | null {
  if (!rights) return null;
  return { ...rights, reviewed_at: fullIso(rights.reviewed_at) };
}

const STRICTNESS = { no: 0, unknown: 1, yes: 2 } as const;

/** Rights less what the source's policy no longer grants. */
function withinPolicy(rights: RoutingRights | null, policy: StandingPolicy | undefined) {
  if (rights === null || policy === undefined) return rights;
  const { permissions, duties } = policy;
  const least = (a: GrantState, b: GrantState) => (STRICTNESS[a] <= STRICTNESS[b] ? a : b);
  return {
    ...rights,
    source_redistribution: least(rights.source_redistribution, permissions.redistribute),
    derived_redistribution: least(rights.derived_redistribution, permissions.derive),
    commercial_use: least(rights.commercial_use, permissions.commercial),
    retention: least(rights.retention, permissions.retain),
    attribution_required:
      duties.attributionRequired === true ? ("yes" as const) : rights.attribution_required,
  };
}

/**
 * Segment condition rows as `scope` may route on them, with their catalogue
 * routing source, licence link, attribution and rights, those within the
 * policy each source has now (`standings`, read from `conditions.source`). Binding
 * an effect to road segments makes a product of it, so either scope drops the
 * rows of a source that policy does not let be worked into what the scope reads.
 * The public scope also drops those a feed's own definition withholds (one the
 * catalogue schedules, keeps disabled or only discovered), an unscheduled
 * catalogue child's, and rows whose licence is not public.
 */
function hydrateSegmentRows(
  rows: SegmentConditionRow[],
  catalog: Catalog,
  scope: Scope,
  standings: ReadonlyMap<string, SourceStanding>,
): SegmentConditionRow[] {
  const feedById = new Map(catalog.feeds.map((feed) => [feed.id, feed] as const));
  // A discovered catalogue child is explicitly outside the scheduled selection.
  // Its retained observations must not regain an old grant through the fallback
  // for remote sources, which legitimately have no local feed descriptor.
  const unscheduledSourceIds = new Set(
    catalog.discovered.filter((feed) => !feedById.has(feed.id)).map((feed) => feed.id),
  );
  const exit = derivedExit(scope);
  const withheldSourceIds = new Set(
    [...standings].filter(([, { withheld }]) => withheld.includes(exit)).map(([id]) => id),
  );
  const undeclaredSourceIds = new Set(
    [...catalog.feeds, ...catalog.discovered, ...catalog.disabled]
      .filter((feed) => feedWithheld(feed).includes(exit))
      .map((feed) => feed.id),
  );
  return rows
    .filter((row) => {
      if (withheldSourceIds.has(row.source_id)) return false;
      if (scope === "operator") return true;
      const license = row.provenance_attribution?.license;
      return (
        !unscheduledSourceIds.has(row.source_id) &&
        !undeclaredSourceIds.has(row.source_id) &&
        isPublicLicense(license) &&
        isPublicLicense(feedById.get(row.source_id)?.license ?? license)
      );
    })
    .map((row) => {
      const feed = feedById.get(row.source_id);
      const attribution = row.provenance_attribution;
      const parentSourceId = feed?.parentSourceId ?? attribution?.parentSourceId;
      return {
        ...row,
        routing_source_id: parentSourceId ?? row.source_id,
        child_source_id: parentSourceId ? row.source_id : null,
        license_url: feed?.licenseUrl ?? attribution?.licenseUrl ?? attribution?.url ?? null,
        attribution:
          attribution?.provider ?? (feed ? resolveAttribution(feed.attribution, new Date()) : null),
        rights: withinPolicy(
          routingRights(feed ? routingRightsOf(feed) : attribution?.rights),
          standings.get(row.source_id)?.policy,
        ),
      };
    });
}

/** How every source `rows` name stands now, in one query. */
function standingsOf(sql: Sql, rows: readonly SegmentConditionRow[]) {
  const ids = [...new Set(rows.map((r) => r.source_id))];
  return ids.length === 0 ? new Map<string, SourceStanding>() : readSourceStandings(sql, ids);
}

/** Weekly buckets on the same stretch with identical rights and contributors. */
type SegmentProfileGroup = {
  fromFraction: number;
  toFraction: number;
  geometry: [number, number][] | null;
  segmentId: string;
  wayId: string | number;
  dir: string;
  freeFlowKph: number | null;
  hours: Record<string, number>;
  nativeSources: string[];
  contributors: Contributor[];
  lineageComplete: boolean;
  permissionLicenses: string[] | null;
};

/** Header selectors come from served captured inputs, never source catalogue labels. */
function capturedPermissionHeader(
  inputs: readonly (readonly string[] | null | undefined)[],
  graph: boolean,
): string {
  const licenses = new Set<string>(graph ? ["ODbL-1.0"] : []);
  for (const input of inputs) {
    if (!input?.length) licenses.add("unknown");
    else
      for (const license of input)
        licenses.add(/^[\x20-\x7e]+$/.test(license) ? license : "unknown");
  }
  return licenses.size ? [...licenses].sort().join(", ") : "unknown";
}

/** The largest speed feed a router accepts (OpenMapX's reader). */
const SPEED_CSV_MAX_BYTES = 32 * 1024 * 1024;

type RoutingSpeedRow = SegmentSpeedCsvRow & {
  permissionLicenses: string[] | null;
  /** Derived from a travel time rather than measured. */
  derived?: boolean;
};

/**
 * The speed feed of `rows` and those of them it carries: measured speeds
 * first, as they were, then the ones derived from travel times. A router
 * refuses a feed above `maxBytes` whole, and the station column gives way
 * before that. Derived speeds that do not fit are left out first, so they
 * cost the measured ones neither.
 */
export function routingSpeedCsv(
  rows: RoutingSpeedRow[],
  includeSites: boolean,
  maxBytes = SPEED_CSV_MAX_BYTES,
): { csv: string; served: RoutingSpeedRow[] } {
  const render = (served: RoutingSpeedRow[], siteLimit: number) => ({
    csv: flowToSegmentSpeedCsv(served, includeSites ? siteLimit : undefined),
    served,
  });
  const derived = rows.filter((r) => r.derived);
  if (derived.length === 0) return render(rows, maxBytes);
  const measured = rows.filter((r) => !r.derived);
  const all = render([...measured, ...derived], Number.POSITIVE_INFINITY);
  return Buffer.byteLength(all.csv) > maxBytes ? render(measured, maxBytes) : all;
}

const DEADLINE_FIELDS = ["fresh_until", "expires_at", "valid_to", "next_transition_at"] as const;
type Deadlines = Pick<RoadConditionRoutingEvidence, (typeof DEADLINE_FIELDS)[number]>;

export function valhallaMaxAge(
  conditions: readonly { routing_evidence: Deadlines }[],
  evaluatedAt: Date,
): number {
  // Dense responses can exceed the argument limit of Math.min(...deadlines).
  let earliest = Infinity;
  for (const { routing_evidence: evidence } of conditions) {
    for (const field of DEADLINE_FIELDS) {
      const value = evidence[field];
      if (value == null) continue;
      const deadline = Date.parse(value);
      if (Number.isFinite(deadline)) earliest = Math.min(earliest, deadline);
    }
  }
  if (earliest === Infinity) return 0;
  return Math.max(0, Math.min(90, Math.floor((earliest - evaluatedAt.getTime()) / 1000)));
}

/** First/last local hour (inclusive) of Valhalla's `constrained` window --
 * `constrained` applies strictly 07:00-19:00 local, `freeflow` at night. */
const DAYTIME_START_HOUR = 7;
const DAYTIME_END_HOUR = 19;

/** Median of a non-empty numeric array (average of the two middle values on
 * an even-length input). Caller guarantees non-empty. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid];
  if (upper === undefined) return Number.NaN;
  if (sorted.length % 2 === 0) {
    const lower = sorted[mid - 1];
    return lower === undefined ? upper : (lower + upper) / 2;
  }
  return upper;
}

/** One row of the `GET /feeds/status` listing: feed metadata + its run status. */
type FeedStatusRow = {
  id: string;
  name: string;
  domain: string;
  hasCredentials: boolean;
  /** By name, as `mobilithek.cert`; never a value. */
  missingCredentials: string[];
  selectionState: "approved" | "discovered" | "configured";
  parentSourceId?: string;
  cadenceSec: number;
  freshnessWindowSec: number;
  rights: EffectiveRights;
  /** Set on a feed the catalogue keeps but never polls, with the catalogue's reason. */
  state?: "disabled";
  disabledReason?: string;
  /** Binding outcomes of this feed's events; absent while it has no bindings. */
  binding?: BindingMetrics;
  speedCoverage?: SpeedCoverage;
  /** What became of a travel-time feed's routes in routing; absent unless the operator opted in. */
  travelTimeCoverage?: TravelTimeCoverage;
  /** How the feed stands with this instance's selection; its publisher is only contacted while `approved`. */
  acquisition?: FeedState;
  /**
   * The heavy process polls it. `hasCredentials` and `missingCredentials` are what
   * the primary sees; `credentials` what the worker last recorded, `unknown`
   * until it recorded anything.
   */
  worker?: { credentials: "present" | "missing" | "unknown"; running?: boolean };
  /** Operator scope: what is reviewed, the review that approves it, and what changed since the last one. */
  review?: {
    required?: string;
    held?: HeldUse;
    description?: ReviewDescription;
    changes?: ReviewChange[];
  };
} & FeedRunStatus;

/** Operator scope: the instance's selection, and what of it does not work yet. */
interface SelectionStatus {
  requested: string[];
  /** The selected feeds that wait for a review, each with the one it needs. */
  waiting?: { id: string; review: string }[];
  /** Selected feeds of which a use is held back from what is retained. */
  held?: ({ id: string } & HeldUse)[];
  /** Approved feeds that stand still. */
  blocked?: { id: string; why: FeedBlock }[];
  workerFeeds: string[];
  /** Selected ids that no review can approve, with why. */
  unavailable: { id: string; state: FeedState }[];
}

/** What the database says of the instance's decisions and processes at a request. */
interface AcquisitionNow {
  revision: number;
  /** The feeds whose approval stands. */
  approved: ReadonlySet<string>;
  roles: readonly ProcessHolder[];
  purges: readonly PendingPurge[];
}

async function acquisitionNow(sql: Sql): Promise<AcquisitionNow> {
  const [{ revision }, approvals, roles, purges] = await Promise.all([
    readInstanceRevision(sql),
    readApprovals(sql),
    readProcessHolders(sql),
    pendingPurges(sql),
  ]);
  const approved = [...approvals].filter(([, a]) => a.review !== null).map(([id]) => id);
  return { revision, approved: new Set(approved), roles: [...roles.values()], purges };
}

/** Operator scope: how far each process has followed the instance, and what is still owed. */
interface InstanceStatus {
  /** The revision last committed. */
  revision: number;
  /** Each role that ever ran: whether a process holds it, and the revision that one acts on. */
  roles: {
    role: IngestRole;
    running: boolean;
    adoptedRevision: number;
    /** The importer release it runs, by its manifest's digest. */
    release?: string;
    /** The feeds it is to poll and cannot, with why. */
    problems?: RoleReport["problems"];
    /** Why it polls none at all. */
    halted?: string;
  }[];
  /** Raw files that may be kept no longer, by the volume that may still hold them. */
  rawPurges?: { feed: string; role: IngestRole; since: string }[];
}

function instanceStatus({ revision, roles, purges }: AcquisitionNow): InstanceStatus {
  return {
    revision,
    roles: roles.map(({ role, live, adoptedRevision, release, report }) => ({
      role,
      running: live,
      adoptedRevision,
      ...(release === null ? {} : { release }),
      ...report,
    })),
    ...(purges.length > 0
      ? {
          rawPurges: purges.map(({ sourceId, role, requestedAt }) => ({
            feed: sourceId,
            role,
            since: requestedAt.toISOString(),
          })),
        }
      : {}),
  };
}

function selectionStatus(plan: AcquisitionPlan): SelectionStatus {
  const requested = [...plan.decisions.values()].filter((d) => d.requested);
  const held = requested.flatMap(({ id, held }) => (held ? [{ id, ...held }] : []));
  const waiting = requested.flatMap(({ id, state, required }) =>
    state === "review_required" && required ? [{ id, review: required }] : [],
  );
  const blocked = [...plan.blocked].map(([id, why]) => ({ id, why }));
  return {
    requested: requested.map((d) => d.id),
    ...(waiting.length > 0 ? { waiting } : {}),
    ...(held.length > 0 ? { held } : {}),
    ...(blocked.length > 0 ? { blocked } : {}),
    workerFeeds: requested.filter((d) => d.delegated).map((d) => d.id),
    unavailable: requested
      .filter((d) => d.required === undefined && d.held === undefined)
      .map(({ id, state }) => ({ id, state })),
  };
}

/** What the database knows of a feed's last runs, in the fields its memory reports them in. */
function runStatusOf(status: SourceOperationalStatus): FeedRunStatus {
  return {
    ...(status.lastAttemptAt ? { lastRunAt: status.lastAttemptAt } : {}),
    ...(status.lastNetworkSuccessAt ? { lastSuccessAt: status.lastNetworkSuccessAt } : {}),
    ...(status.activeEvents != null ? { lastRowCount: status.activeEvents } : {}),
  };
}

/**
 * Registers `GET /feeds/status`: every scheduled feed of the catalogue,
 * joined with its runtime status (last run/success/error, row count) and with
 * how well its events bind to the segment spine, then the discovered catalogue
 * children and the disabled feeds with their reason. Mirrors the scheduler's
 * own credential check (a feed runs iff no credential it needs is missing) so
 * the two never disagree.
 *
 * The binding metrics are a read-only extra, so a failing metrics query is
 * logged and the listing is still served — just without `binding` keys.
 */
export function registerFeedStatusRoute(
  app: FastifyInstance,
  statusStore: FeedStatusStore,
  catalog: Catalog,
  bindingMetrics: BindingMetricsReader,
  sourceStatus?: SourceStatusReader,
  graphStatus?: FeedGraphStatusReader,
  coverage?: () => Promise<Map<string, SpeedCoverage>>,
  travelTimes?: () => Promise<Map<string, TravelTimeCoverage>>,
  acquisition?: {
    plan: AcquisitionPlan;
    now: () => Promise<AcquisitionNow>;
  },
): void {
  // The service validated it at boot, before any route was registered.
  const instanceId = resolveInstanceId();
  app.get("/feeds/status", async (req) => {
    const collectedAt = new Date().toISOString();
    let durable = new Map<string, SourceOperationalStatus>();
    let graph: FeedGraphStatus = { generation: null, status: "unknown", regions: [] };
    if (sourceStatus) {
      try {
        durable = await sourceStatus();
      } catch (err) {
        app.log.error({ err }, "source status unavailable for /feeds/status");
      }
    }
    if (graphStatus) {
      try {
        graph = await graphStatus();
      } catch (err) {
        app.log.error({ err }, "graph status unavailable for /feeds/status");
      }
    }
    let metrics: Map<string, BindingMetrics> = new Map();
    try {
      metrics = await bindingMetrics();
    } catch (err) {
      app.log.error({ err }, "binding metrics unavailable for /feeds/status");
    }
    let speeds: Map<string, SpeedCoverage> | undefined;
    if (coverage && scopeOf(req) === "operator") {
      try {
        speeds = await coverage();
      } catch (err) {
        app.log.error({ err }, "speed coverage unavailable for /feeds/status");
      }
    }
    let times: Map<string, TravelTimeCoverage> | undefined;
    if (travelTimes && scopeOf(req) === "operator" && travelTimeRoutingFromEnv()) {
      try {
        times = await travelTimes();
      } catch (err) {
        app.log.error({ err }, "travel-time coverage unavailable for /feeds/status");
      }
    }
    const operator = scopeOf(req) === "operator";
    let since: AcquisitionNow | undefined;
    if (acquisition) {
      try {
        since = await acquisition.now();
      } catch (err) {
        app.log.error({ err }, "approvals and roles unavailable for /feeds/status");
      }
    }
    const heavy = since?.roles.find(({ role }) => role === "heavy");
    // A review is long and this answer is polled: the selected feeds' and the ones asked for.
    const named = (req.query as { review?: unknown }).review;
    const asked = new Set(typeof named === "string" ? named.split(",").map((s) => s.trim()) : []);
    const standing = (id: string): Partial<FeedStatusRow> => {
      const decision = acquisition?.plan.decisions.get(id);
      if (!decision) return {};
      const outcome = durable.get(id)?.lastOutcome;
      const { required, held, description, changes } = decision;
      // An operator can have withdrawn it since this process started.
      const withdrawn = decision.state === "approved" && since?.approved.has(id) === false;
      const state = withdrawn ? "review_required" : decision.state;
      return {
        acquisition: state,
        ...(decision.delegated
          ? {
              worker: {
                credentials:
                  outcome === undefined
                    ? "unknown"
                    : outcome === "missing_configuration"
                      ? "missing"
                      : "present",
                ...(operator && since && state === "approved"
                  ? { running: heavy?.live === true }
                  : {}),
              },
            }
          : {}),
        ...(operator && description && (decision.requested || asked.has(id))
          ? {
              review: {
                ...(required ? { required } : {}),
                ...(held ? { held } : {}),
                description,
                ...(changes ? { changes } : {}),
              },
            }
          : {}),
      };
    };
    const metadata = (feed: CatalogFeed) => ({
      id: feed.id,
      name: feed.name,
      domain: feed.domain,
      cadenceSec: feed.cadenceSec,
      freshnessWindowSec: feed.freshnessWindowSec,
      rights: feed.rights,
    });
    const configured = (feed: CatalogFeed): FeedStatusRow => {
      const gap = acquisition?.plan.unprovided.get(feed.id);
      return {
        ...metadata(feed),
        hasCredentials: gap === undefined,
        missingCredentials: gap?.names ?? [],
        selectionState: feed.selectionState ?? "configured",
      };
    };
    const feeds: FeedStatusRow[] = [];
    for (const feed of catalog.feeds) {
      const binding = metrics.get(feed.id);
      const persisted = durable.get(feed.id);
      const speedCoverage = speeds?.get(feed.id);
      const travelTimeCoverage = times?.get(feed.id);
      const { lastError, ...run }: FeedRunStatus = persisted
        ? { ...runStatusOf(persisted), ...persisted }
        : (statusStore.get(feed.id) ?? {});
      feeds.push({
        ...configured(feed),
        parentSourceId: feed.parentSourceId,
        ...run,
        // It tells what a name resolved to and what answered there, and a publisher chose that
        // name with a link or a redirect. The public has `lastOutcome` and `lastErrorAt`.
        ...(operator && lastError !== undefined ? { lastError } : {}),
        ...(binding ? { binding } : {}),
        ...(speedCoverage ? { speedCoverage } : {}),
        ...(travelTimeCoverage ? { travelTimeCoverage } : {}),
        ...standing(feed.id),
      });
    }
    for (const feed of catalog.discovered) {
      feeds.push({
        ...metadata(feed),
        hasCredentials: false,
        missingCredentials: [],
        selectionState: "discovered",
        parentSourceId: feed.parentSourceId,
        ...standing(feed.id),
      });
    }
    for (const feed of catalog.disabled) {
      feeds.push({
        ...configured(feed),
        state: "disabled",
        ...(feed.disabled !== undefined ? { disabledReason: feed.disabled.reason } : {}),
        ...standing(feed.id),
      });
    }
    return {
      schemaVersion: "2.0",
      instanceId,
      collectedAt,
      graph,
      ...(acquisition && operator ? { selection: selectionStatus(acquisition.plan) } : {}),
      ...(since && operator ? { instance: instanceStatus(since) } : {}),
      feeds,
    };
  });
}

/**
 * The segment-spine endpoints: routing outputs over bound situation effects
 *   GET /valhalla/exclusions.json · /segments/conditions.json
 * and the speed surface and operator status
 *   GET /segments.geojson, /segments/speed.csv, /segments/speed-ways.csv, /segments/profiles.json,
 *       /feeds/status
 * Records themselves leave through the record API (`api/routes.ts`). Every
 * route here reads in the request's scope.
 *
 * The routing outputs drop a withheld source's rows and, in the public scope,
 * rows whose licence is not public (`hydrateSegmentRows`).
 *
 * The speed surface (`/segments.geojson`, `/segments/speed.csv`) serves
 * `segment_speed`, a fused product: for a segment with a single contributing
 * source it is effectively that source's own reading. A speed to which a source
 * contributed that is withheld from the scope's derived products
 * (`segment_speed.contributing`, which a propagated estimate inherits from its
 * measurement) is left out:
 * `/segments.geojson` keeps the segment's geometry without speed properties,
 * `/segments/speed.csv` omits the row. In the public scope captured own/upstream permission IDs must also pass the current reviewed policy.
 * Missing permission evidence fails closed.
 * With `TRAVEL_TIME_ROUTING` the CSV, and only it, also carries speeds derived
 * from travel times, under the same scope rules.
 *
 * `/segments/profiles.json` serves the weekly profiles, each bucket recording
 * the sources it was built from (`segment_profile.contributing`). A
 * segment whose profile a withheld source contributed to is left out, and in
 * the public scope one whose provenance is unrecorded.
 */
export function registerPublishRoutes(
  app: FastifyInstance,
  sql: Sql,
  statusStore: FeedStatusStore,
  catalog: Catalog,
  plan?: AcquisitionPlan,
): void {
  // The public's answers are held to a size like any other; the operator's own servers read
  // whole networks here, whose size is not a publisher's to choose.
  const limited = runner(sql, () => new ReadAllowance(readBytes()));
  const unlimited = runner(sql);
  const dbOf = (req: FastifyRequest) => (scopeOf(req) === "operator" ? unlimited : limited);

  app.get("/valhalla/exclusions.json", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const bbox = parseBbox(q.bbox);
    if (!bbox) return reply.status(400).send({ error: "bbox required: west,south,east,north" });
    const at = q.at ? new Date(q.at) : new Date();
    if (Number.isNaN(at.getTime())) {
      return reply.status(400).send({ error: "at must be an ISO 8601 timestamp" });
    }
    const raw = await readSegmentConditionRows(dbOf(req), {
      at,
      bbox,
      resolverVersion: RESOLVER_VERSION,
    });
    const evaluatedAt = new Date();
    const scope = scopeOf(req);
    const rows = hydrateSegmentRows(raw, catalog, scope, await standingsOf(sql, raw));
    const projected = segmentConditionsToJson(rows, at, {
      resolverVersion: RESOLVER_VERSION,
      evaluatedAt,
    });
    const exclusions = segmentConditionsToExclusions(projected.conditions, {
      activeAt: at,
      evaluatedAt,
    });
    reply.header("Content-Type", "application/json");
    const maxAge = valhallaMaxAge(projected.conditions, evaluatedAt);
    reply.header("Cache-Control", `public, max-age=${maxAge}`);
    const licenses = new Set(projected.conditions.map((c) => c.routing_evidence.source_license));
    reply.header("X-Data-License", licenses.size > 0 ? [...licenses].sort().join(", ") : "unknown");
    return reply.send({ ...exclusions, routing_evidence: projected });
  });

  app.get("/segments.geojson", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const bbox = parseBbox(q.bbox);
    if (!bbox) return reply.status(400).send({ error: "bbox required: west,south,east,north" });
    const [west, south, east, north] = bbox;
    // postgres-js returns `timestamptz` as a JS `Date`, not a string (same as
    // the observations readers) -- coerce to ISO before handing rows to
    // segmentsToGeoJSON, which expects SegmentSpeedRow.observedAt as a string.
    const rawRows = await dbOf(req).execute<
      Array<
        Omit<SegmentSpeedRow, "observedAt"> & {
          observedAt?: string | Date | null;
          permissionLicenses: string[] | null;
        }
      >
    >(
      `SELECT s.segment_id AS "segmentId", s.dir, s.highway, s.ref,
              ST_AsGeoJSON(measurement.geom) AS geojson,
              sp.from_fraction AS "fromFraction", sp.to_fraction AS "toFraction",
              sp.speed_ratio AS "speedRatio", sp.los, sp.confidence,
              sp.current_kph AS "currentKph", sp.free_flow_kph AS "freeFlowKph",
              sp.observed_at AS "observedAt",sp.permission_licenses AS "permissionLicenses",
              COALESCE(sp.field_sources, jsonb_build_object('geometry', jsonb_build_array('openstreetmap'))) AS "fieldSources",
              COALESCE(sp.field_contributors, jsonb_build_object('geometry', conditions.flow_osm_credit())) AS "fieldContributors",
              COALESCE(sp.field_lineage_complete, jsonb_build_object('geometry',true,'speed',sp.current_kph IS NULL,'freeFlow',sp.free_flow_kph IS NULL,'ratio',sp.speed_ratio IS NULL,'los',sp.los IS NULL,'confidence',sp.confidence IS NULL)) AS "fieldLineageComplete"
       FROM conditions.road_segment s
       LEFT JOIN conditions.segment_speed sp
         ON sp.segment_id = s.segment_id AND (SELECT conditions.segment_speeds_current())
         AND ${speedScopeClause(scopeOf(req))}
       CROSS JOIN LATERAL (
         SELECT CASE WHEN sp.segment_id IS NULL THEN s.geom
           ELSE ST_LineSubstring(s.geom, sp.from_fraction, sp.to_fraction) END AS geom
       ) measurement
       WHERE s.geom && ST_MakeEnvelope($1, $2, $3, $4, 4326)
         AND measurement.geom && ST_MakeEnvelope($1, $2, $3, $4, 4326)
       LIMIT 20000`,
      [west, south, east, north],
    );
    const rows: SegmentSpeedRow[] = rawRows.map((row) => ({
      ...row,
      observedAt: row.observedAt instanceof Date ? row.observedAt.toISOString() : row.observedAt,
    }));
    reply.header("Content-Type", "application/geo+json");
    reply.header("Cache-Control", "public, max-age=60");
    reply.header(
      "X-Data-License",
      capturedPermissionHeader(
        rawRows
          .filter((r) => r.currentKph != null || r.los != null || r.freeFlowKph != null)
          .map((r) => r.permissionLicenses),
        rawRows.length > 0,
      ),
    );
    return reply.send(segmentsToGeoJSON(rows));
  });

  app.get("/segments/speed-ways.csv", async (req, reply) => {
    const rows = await dbOf(req).execute<{ wayId: string; permissionLicenses: string[] | null }[]>(
      speedWaysSql(scopeOf(req), travelTimeRoutingFromEnv()),
    );
    reply.header("Cache-Control", "private, no-store");
    if (rows.length > MAX_SPEED_WAYS)
      return reply.code(503).send({ error: "speed way inventory exceeds the router limit" });
    reply.header("Content-Type", "text/csv");
    reply.header(
      "X-Data-License",
      capturedPermissionHeader(
        rows.map((row) => row.permissionLicenses),
        rows.length > 0,
      ),
    );
    return reply.send(["way_id", ...rows.map((row) => row.wayId)].join("\n"));
  });

  // Neither a counter nor an estimate proves a measured road interval. Speeds
  // derived from travel times follow the measured ones, and only where the
  // operator opted in: a router spends its limits on the rows it reads first.
  app.get("/segments/speed.csv", async (req, reply) => {
    const { coverage } = req.query as { coverage?: string };
    if (coverage !== undefined && coverage !== "1")
      return reply.code(400).send({ error: "coverage must be 1" });
    const includeSites = coverage === "1";
    const scope = scopeOf(req);
    const travelTimes = travelTimeRoutingFromEnv();
    const rows = await dbOf(req).execute<RoutingSpeedRow[]>(
      `SELECT ${travelTimes ? "false AS derived," : ""} rs.way_id AS "wayId", rs.dir, sp.current_kph AS "currentKph",
              sp.free_flow_kph AS "freeFlowKph", sp.los,sp.permission_licenses AS "permissionLicenses",
              sp.from_fraction AS "fromFraction", sp.to_fraction AS "toFraction",
              ${
                includeSites
                  ? `sp.speed_sites::text[] AS "speedSites", (SELECT published_at FROM conditions.segment_speed_publication) AS "refreshedAt", NULL::timestamptz AS "validUntil",
                 sp.native_field_sources #>> '{speed,0}' AS "speedSource",`
                  : ""
              }
              CASE WHEN sp.from_fraction > 0 OR sp.to_fraction < 1 THEN
                ST_AsGeoJSON(ST_LineSubstring(rs.geom,sp.from_fraction,sp.to_fraction))::jsonb->'coordinates'
              END AS shape
       FROM conditions.segment_speed sp
       JOIN conditions.road_segment rs USING (segment_id)
       WHERE sp.current_kph IS NOT NULL AND NOT sp.is_estimated
         AND sp.from_fraction < sp.to_fraction AND (SELECT conditions.segment_speeds_current())
         AND ${speedScopeClause(scope)}
       ${travelTimes ? `UNION ALL ${travelTimeRowsSql(scope, includeSites)}` : ""}`,
    );
    const { csv, served } = routingSpeedCsv(rows, includeSites);
    if (served.length < rows.length)
      app.log.warn("speed feed too large for a router: travel times left out");
    reply.header("Content-Type", "text/csv");
    // A cached response could outlive a travel time or its withdrawal.
    reply.header("Cache-Control", travelTimes ? "private, no-store" : "public, max-age=60");
    reply.header(
      "X-Data-License",
      capturedPermissionHeader(
        served.map((r) => r.permissionLicenses),
        served.length > 0,
      ),
    );
    return reply.send(csv);
  });

  // Weekly speed-profile export for the OpenMapX predicted-traffic baker,
  // which expands each segment into Valhalla's 2016 five-minute weekly buckets
  // and bakes them via `valhalla_add_predicted_traffic`. One entry per directed
  // stretch that has at least one `segment_profile` bucket.
  //
  // `hourly[dow * 24 + tod_hour] = speed_kph` (null where no bucket exists)
  // is **Sunday-first (dow 0=Sun...6=Sat), in the segment's REGION-LOCAL
  // time** -- this is exactly Valhalla's own `DateTime::second_of_week`
  // bucket convention (source-verified), NOT UTC and NOT Monday-first. The baker indexes this array directly;
  // re-deriving a different week start on that side would silently shift
  // every region's rush hour.
  //
  // A stretch is omitted whole when any of its buckets was built from a
  // withheld source, or for the public from no recorded source: `constrained_kph`
  // blends the daytime buckets, so a partial profile would still carry that
  // source's history.
  app.get("/segments/profiles.json", async (req, reply) => {
    const { coverage } = req.query as { coverage?: string };
    if (coverage !== undefined && coverage !== "1")
      return reply.code(400).send({ error: "coverage must be 1" });
    const scope = scopeOf(req);
    const allowed = noneOfWithheld("c.contributing", derivedExit(scope));
    // The same acquisition often supplies an entire week. Group identical
    // evidence first so each receipt set is checked once per stretch, while a
    // single withheld bucket still disqualifies the whole public profile.
    const rows = await dbOf(req).execute<SegmentProfileGroup[]>(
      `WITH buckets AS (
         SELECT segment_id, from_fraction, to_fraction, contributing, permission_licenses,
                contributor_receipt_ids, lineage_complete,
                jsonb_object_agg(dow * 24 + tod_hour, speed_kph) AS hours
         FROM conditions.segment_profile
         ${coverage === "1" ? "" : "WHERE from_fraction=0 AND to_fraction=1"}
         GROUP BY segment_id, from_fraction, to_fraction, contributing, permission_licenses,
                  contributor_receipt_ids, lineage_complete
       ), checked AS MATERIALIZED (
         SELECT b.*, conditions.flow_receipt_permissions(contributor_receipt_ids,
            lineage_complete,${CONTRIBUTOR_RECEIPT_VERSION}) IS NOT NULL AS verified
         FROM buckets b
       ), profiles AS (
         SELECT c.*, row_number() OVER stretch AS part,
                ${
                  scope === "operator"
                    ? `bool_and(${allowed}) OVER stretch`
                    : `bool_and(verified AND cardinality(contributing)>0
                  AND conditions.flow_public_licenses(permission_licenses)
                  AND ${allowed}) OVER stretch`
                } AS allowed
         FROM checked c
         WINDOW stretch AS (PARTITION BY segment_id, from_fraction, to_fraction)
       )
       SELECT rs.segment_id AS "segmentId", rs.way_id AS "wayId", rs.dir, rs.free_flow_kph AS "freeFlowKph",
              p.from_fraction AS "fromFraction", p.to_fraction AS "toFraction",
              CASE WHEN (p.from_fraction>0 OR p.to_fraction<1) AND p.part=1
                THEN ST_AsGeoJSON(ST_LineSubstring(rs.geom,p.from_fraction,p.to_fraction), 12)::jsonb->'coordinates'
              END AS geometry,
              p.hours, p.contributing AS "nativeSources", p.permission_licenses AS "permissionLicenses",
              p.verified AS "lineageComplete",
              (SELECT conditions.flow_credit_union(jsonb_agg(r.contributors)) FROM unnest(p.contributor_receipt_ids) ids
                JOIN conditions.contributor_receipt r ON r.id=ids AND r.version=${CONTRIBUTOR_RECEIPT_VERSION}) AS contributors
       FROM profiles p JOIN conditions.road_segment rs USING (segment_id)
       WHERE p.allowed ${coverage === "1" ? "AND rs.free_flow_kph > 0 AND rs.free_flow_kph < 'Infinity'::float8" : ""}
       ORDER BY p.segment_id, p.from_fraction, p.to_fraction, p.part`,
    );

    const byStretch = new Map<
      string,
      {
        extent?: { from_fraction: number; to_fraction: number; geometry: [number, number][] };
        wayId: string | number;
        dir: string;
        freeFlowKph: number | null;
        hourly: (number | null)[];
        nativeSources: Set<string>;
        contributors: Map<string, Contributor>;
        lineageComplete: boolean;
      }
    >();
    for (const row of rows) {
      const key = `${row.segmentId}:${row.fromFraction}:${row.toFraction}`;
      let entry = byStretch.get(key);
      if (!entry) {
        const partial = row.fromFraction !== 0 || row.toFraction !== 1;
        if (partial && !row.geometry) continue;
        entry = {
          ...(row.geometry
            ? {
                extent: {
                  from_fraction: row.fromFraction,
                  to_fraction: row.toFraction,
                  geometry: row.geometry,
                },
              }
            : {}),
          wayId: row.wayId,
          dir: row.dir,
          freeFlowKph: row.freeFlowKph,
          hourly: new Array<number | null>(168).fill(null),
          nativeSources: new Set(),
          contributors: new Map(),
          lineageComplete: true,
        };
        byStretch.set(key, entry);
      }
      for (const [hour, speed] of Object.entries(row.hours)) entry.hourly[Number(hour)] = speed;
      for (const source of row.nativeSources) entry.nativeSources.add(source);
      for (const credit of row.contributors) entry.contributors.set(JSON.stringify(credit), credit);
      entry.lineageComplete &&= row.lineageComplete;
    }

    const [osm] = await sql`SELECT conditions.flow_osm_credit() AS credits`;
    const segments = [...byStretch.values()].map(
      ({
        wayId,
        dir,
        extent,
        freeFlowKph,
        hourly,
        nativeSources,
        contributors,
        lineageComplete,
      }) => {
        // Median of the daytime (07:00-19:00 local, inclusive) buckets only;
        // Valhalla treats an absent/0 constrained speed as "don't set" and
        // warns on predicted-without-freeflow/constrained, so this always
        // falls back to free_flow_kph rather than omitting the field.
        const daytime = hourly.filter(
          (v, i): v is number =>
            v != null && i % 24 >= DAYTIME_START_HOUR && i % 24 <= DAYTIME_END_HOUR,
        );
        const constrainedKph = daytime.length > 0 ? median(daytime) : freeFlowKph;
        for (const credit of osm?.credits ?? []) contributors.set(JSON.stringify(credit), credit);
        return {
          way_id: String(wayId),
          dir,
          ...extent,
          free_flow_kph: freeFlowKph,
          constrained_kph: constrainedKph,
          hourly,
          lineage_version: 1,
          native_sources: [...nativeSources].sort(),
          contributors: [...contributors.values()],
          lineage_complete: lineageComplete,
        };
      },
    );

    reply.header("Content-Type", "application/json");
    reply.header("Cache-Control", "public, max-age=3600");
    reply.header(
      "X-Data-License",
      capturedPermissionHeader(
        rows.map((r) => r.permissionLicenses),
        rows.length > 0,
      ),
    );
    return reply.send(segments);
  });

  // Routing feed of the BOUND effects in effect at `at` (default now), one row
  // per effect keyed by directed OSM way spans, for the OpenMapX live traffic
  // writer. A withheld source's rows are dropped, and in the public scope rows
  // whose licence is not public. Only
  // `exact`/`likely` bindings are read; see `readSegmentConditionRows` for the
  // span geometry.
  app.get("/segments/conditions.json", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const bbox = q.bbox === undefined ? undefined : parseBbox(q.bbox);
    if (bbox === null)
      return reply.status(400).send({ error: "bbox must be west,south,east,north" });
    const at = q.at ? new Date(q.at) : new Date();
    if (Number.isNaN(at.getTime())) {
      return reply.status(400).send({ error: "at must be an ISO 8601 timestamp" });
    }
    if (q.scheduled !== undefined && q.scheduled !== "1")
      return reply.code(400).send({ error: "scheduled must be 1" });
    const rows = await readSegmentConditionRows(dbOf(req), {
      at,
      ...(bbox ? { bbox } : {}),
      resolverVersion: RESOLVER_VERSION,
    });
    const scope = scopeOf(req);
    const served = hydrateSegmentRows(rows, catalog, scope, await standingsOf(sql, rows));
    const projected = segmentConditionsToJson(served, at, {
      scheduled: q.scheduled === "1",
      resolverVersion: RESOLVER_VERSION,
      evaluatedAt: new Date(),
    });
    reply.header("Content-Type", "application/json");
    reply.header("Cache-Control", "public, max-age=60");
    const licenses = new Set(
      [...projected.conditions, ...(projected.scheduled_closures ?? [])].map(
        (c) => c.routing_evidence.source_license,
      ),
    );
    reply.header("X-Data-License", licenses.size > 0 ? [...licenses].sort().join(", ") : "unknown");
    return reply.send(projected);
  });

  registerFeedStatusRoute(
    app,
    statusStore,
    catalog,
    createBindingMetricsReader(sql),
    () => readSourceOperationalStatus(sql),
    () => readFeedGraphStatus(sql),
    () => readSpeedCoverage(sql),
    () => readTravelTimeCoverage(sql),
    plan ? { plan, now: () => acquisitionNow(sql) } : undefined,
  );
}
