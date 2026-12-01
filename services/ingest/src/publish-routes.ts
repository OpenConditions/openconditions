import {
  CONTRIBUTOR_RECEIPT_VERSION,
  type Contributor,
  IRREGULARITY_CAUSES,
  IRREGULARITY_LEVELS,
  type IrregularityCause,
  type IrregularityLevel,
  readSegmentConditionRows,
  type Scope,
  type SegmentConditionRow,
} from "@openconditions/core";
import { resolveInstanceId } from "@openconditions/core/server";
import {
  type Catalog,
  type EffectiveRights,
  isPublicLicense,
  missingCredentials,
  resolveAttribution,
} from "@openconditions/ingest-framework";
import type { RoutingRights } from "@openconditions/model";
import {
  type CorridorAnomalyRow,
  corridorsToGeoJSON,
  flowToSegmentSpeedCsv,
  type SegmentSpeedCsvRow,
  type SegmentSpeedRow,
  segmentConditionsToExclusions,
  segmentConditionsToJson,
  segmentsToGeoJSON,
} from "@openconditions/publishers";
import { RESOLVER_VERSION } from "@openconditions/roads";
import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import { parseBbox } from "./api/query.js";
import { scopeOf } from "./api/scope.js";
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

type Sql = postgres.Sql;
type BBox = [number, number, number, number];

export interface FeedGraphStatus {
  generation: string | null;
  status: "ready" | "partial" | "missing" | "unknown";
  regions: string[];
}
export type FeedGraphStatusReader = () => Promise<FeedGraphStatus>;

export async function readFeedGraphStatus(sql: Sql): Promise<FeedGraphStatus> {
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

/**
 * Segment condition rows as `scope` may route on them, with their catalogue
 * routing source, licence link, attribution and rights. The public scope
 * drops a restricted source's rows (restricted in `storedRestricted`, read
 * from `conditions.source`, or a feed the catalogue schedules, keeps
 * disabled or only discovered), an unscheduled catalogue child's, and rows
 * whose licence is not public; the operator scope keeps every row.
 */
export function hydrateSegmentRows(
  rows: SegmentConditionRow[],
  catalog: Catalog,
  scope: Scope,
  storedRestricted: ReadonlySet<string>,
): SegmentConditionRow[] {
  const feedById = new Map(catalog.feeds.map((feed) => [feed.id, feed] as const));
  // A discovered catalogue child is explicitly outside the scheduled selection.
  // Its retained observations must not regain an old grant through the fallback
  // for remote sources, which legitimately have no local feed descriptor.
  const unscheduledSourceIds = new Set(
    catalog.discovered.filter((feed) => !feedById.has(feed.id)).map((feed) => feed.id),
  );
  const restrictedSourceIds = new Set([
    ...storedRestricted,
    ...[...catalog.feeds, ...catalog.discovered, ...catalog.disabled]
      .filter((feed) => feed.restricted)
      .map((feed) => feed.id),
  ]);
  return rows
    .filter((row) => {
      if (scope === "operator") return true;
      const license = row.provenance_attribution?.license;
      return (
        !unscheduledSourceIds.has(row.source_id) &&
        !restrictedSourceIds.has(row.source_id) &&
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
        rights: routingRights(feed ? routingRightsOf(feed) : attribution?.rights),
      };
    });
}

/**
 * The source ids of `rows` that `conditions.source` marks restricted, in one
 * query; none for the operator, who routes on every row.
 */
async function storedRestrictedOf(
  sql: Sql,
  rows: readonly SegmentConditionRow[],
  scope: Scope,
): Promise<Set<string>> {
  const ids = [...new Set(rows.map((r) => r.source_id))];
  if (scope === "operator" || ids.length === 0) return new Set();
  const found = await sql<{ id: string }[]>`
    SELECT id FROM conditions.source WHERE id = ANY(${ids}::text[]) AND restricted`;
  return new Set(found.map((r) => r.id));
}

function speedTableForScope(scope: Scope): string {
  return scope === "operator" ? "conditions.segment_speed" : "conditions.segment_speed_public";
}

const LEVEL_RANK_SQL =
  "CASE irregularity_level WHEN 'severe' THEN 4 WHEN 'major' THEN 3 WHEN 'moderate' THEN 2 WHEN 'minor' THEN 1 ELSE 0 END";

function allowedLevelsFromMin(minLevel: IrregularityLevel): IrregularityLevel[] {
  const idx = IRREGULARITY_LEVELS.indexOf(minLevel);
  return [...IRREGULARITY_LEVELS.slice(idx)];
}

function parseMinLevel(raw: string | undefined): IrregularityLevel | null | "invalid" {
  if (raw == null || raw === "") return null;
  if ((IRREGULARITY_LEVELS as readonly string[]).includes(raw)) {
    return raw as IrregularityLevel;
  }
  return "invalid";
}

function parseCause(raw: string | undefined): IrregularityCause | null | "invalid" {
  if (raw == null || raw === "") return null;
  if ((IRREGULARITY_CAUSES as readonly string[]).includes(raw)) {
    return raw as IrregularityCause;
  }
  return "invalid";
}

function parseLimit(
  raw: string | undefined,
  defaultLimit: number,
  maxLimit: number,
): number | "invalid" {
  if (raw == null || raw === "") return defaultLimit;
  if (!/^\d+$/.test(raw)) return "invalid";
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return "invalid";
  return Math.min(parsed, maxLimit);
}

/**
 * The SQL condition, over a table with a `contributing` source-id array
 * (`segment_speed` / `segment_speed_public` aliased `sp`), under which
 * `scope` may read a derived value: the operator any, the public none a
 * restricted, missing, or non-public-licensed source contributed to, and all
 * captured measurement licences are public.
 */
function speedScopeClause(scope: Scope, alias = "sp"): string {
  return scope === "operator"
    ? "true"
    : `conditions.flow_speed_public(${alias}.contributing, ${alias}.permission_licenses)`;
}

/**
 * Caps HTTP `Cache-Control` `max-age` to the earliest served expiry deadline so
 * proxies never serve anomaly or corridor payloads past `valid_until` or
 * `cause_valid_until`.
 */
function cacheMaxAgeSeconds(
  deadlines: ReadonlyArray<string | Date | null | undefined>,
  capSec = 60,
): number {
  const nowMs = Date.now();
  let minSec = capSec;
  for (const d of deadlines) {
    if (d == null) continue;
    const ms = d instanceof Date ? d.getTime() : Date.parse(d);
    if (!Number.isFinite(ms)) continue;
    const remainingSec = Math.max(0, Math.floor((ms - nowMs) / 1000));
    if (remainingSec < minSec) minSec = remainingSec;
  }
  return minSec;
}

/**
 * SQL predicate verifying that every active constituent segment of corridor `c`
 * still has a live measured speed row in `speedTable` matching its evaluated
 * anomaly digest/timestamp.
 */
function corridorConstituentsFreshSql(scope: Scope, speedTable: string): string {
  return `NOT EXISTS (
    SELECT 1
    FROM unnest(c.active_segment_ids) AS cid
    LEFT JOIN ${speedTable} csp
      ON csp.segment_id = cid AND ${speedScopeClause(scope, "csp")}
    LEFT JOIN conditions.segment_anomaly ca
      ON ca.segment_id = cid AND ca.scope = c.scope AND ca.valid_until > now()
    WHERE csp.segment_id IS NULL
       OR csp.is_estimated IS TRUE
       OR ca.segment_id IS NULL
       OR (
         ca.evaluated_speed_digest IS NOT NULL
         AND (
           csp.speed_reading_digest IS DISTINCT FROM ca.evaluated_speed_digest
           OR csp.speed_observed_at IS DISTINCT FROM ca.evaluated_speed_at
         )
       )
  )`;
}

/**
 * The SQL condition, over `segment_profile` aliased `sp`, under which `scope`
 * may read a segment's weekly profile: the operator any, the public none with
 * a bucket that names a restricted source or no source at all (provenance
 * unknown, so withheld). One pass over the buckets, not one per row.
 */
function profileScopeClause(scope: Scope): string {
  if (scope === "operator") return "true";
  return `sp.segment_id NOT IN (
    SELECT withheld.segment_id FROM conditions.segment_profile withheld
     WHERE cardinality(withheld.contributing) = 0
        OR NOT withheld.lineage_complete
        OR conditions.flow_receipt_permissions(withheld.contributor_receipt_ids,withheld.lineage_complete,${CONTRIBUTOR_RECEIPT_VERSION}) IS NULL
        OR NOT conditions.flow_public_licenses(withheld.permission_licenses)
        OR EXISTS (SELECT 1 FROM conditions.source scope_source
          WHERE scope_source.id = ANY(withheld.contributing) AND scope_source.restricted))`;
}

/** One `road_segment JOIN segment_profile` row: a single weekly-profile bucket
 * for a directed segment, from the weekly-profile derive job. `wayId` is a
 * bigint column -- postgres-js returns it as a `string`, not a `number` (same
 * convention as `SegmentSpeedCsvRow.wayId`). */
type SegmentProfileBucketRow = {
  segmentId: string;
  wayId: string | number;
  dir: string;
  freeFlowKph: number | null;
  dow: number;
  todHour: number;
  speedKph: number;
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

/** First/last local hour (inclusive) of Valhalla's `constrained` window --
 * `constrained` applies strictly 07:00-19:00 local, `freeflow` at night. */
const DAYTIME_START_HOUR = 7;
const DAYTIME_END_HOUR = 19;

/** Median of a non-empty numeric array (average of the two middle values on
 * an even-length input). Caller guarantees non-empty. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/** Adapt postgres-js to the QueryRunner (`execute`) interface the readers expect. */
function runner(sql: Sql) {
  return {
    async execute<T = unknown>(q: string, p?: unknown[]): Promise<T> {
      const rows = p ? await sql.unsafe(q, p as never[]) : await sql.unsafe(q);
      return rows as T;
    },
  };
}

/** One row of the `GET /feeds/status` listing: feed metadata + its run status. */
export type FeedStatusRow = {
  id: string;
  name: string;
  domain: string;
  hasCredentials: boolean;
  missingEnv: string[];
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
} & FeedRunStatus;

function legacyStatus(status: SourceOperationalStatus): FeedRunStatus {
  return {
    ...(status.lastAttemptAt ? { lastRunAt: status.lastAttemptAt } : {}),
    ...(status.lastNetworkSuccessAt ? { lastSuccessAt: status.lastNetworkSuccessAt } : {}),
    ...(status.lastError ? { lastError: status.lastError } : {}),
    ...(status.lastErrorAt ? { lastErrorAt: status.lastErrorAt } : {}),
    ...(status.activeEvents != null ? { lastRowCount: status.activeEvents } : {}),
    ...(status.lastDurationMs != null ? { lastDurationMs: status.lastDurationMs } : {}),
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
): void {
  // The service validated it at boot, before any route was registered.
  const instanceId = resolveInstanceId();
  app.get("/feeds/status", async () => {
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
    const feeds: FeedStatusRow[] = [];
    for (const feed of catalog.feeds) {
      const missingEnv = missingCredentials(feed);
      const binding = metrics.get(feed.id);
      const persisted = durable.get(feed.id);
      feeds.push({
        id: feed.id,
        name: feed.name,
        domain: feed.domain,
        hasCredentials: missingEnv.length === 0,
        missingEnv,
        selectionState: feed.selectionState ?? "configured",
        parentSourceId: feed.parentSourceId,
        cadenceSec: feed.cadenceSec,
        freshnessWindowSec: feed.freshnessWindowSec,
        rights: feed.rights,
        ...(persisted
          ? { ...legacyStatus(persisted), ...persisted }
          : (statusStore.get(feed.id) ?? {})),
        ...(binding ? { binding } : {}),
      });
    }
    for (const feed of catalog.discovered) {
      feeds.push({
        id: feed.id,
        name: feed.name,
        domain: feed.domain,
        hasCredentials: false,
        missingEnv: [],
        selectionState: "discovered",
        parentSourceId: feed.parentSourceId,
        cadenceSec: feed.cadenceSec,
        freshnessWindowSec: feed.freshnessWindowSec,
        rights: feed.rights,
      });
    }
    for (const feed of catalog.disabled) {
      const missingEnv = missingCredentials(feed);
      feeds.push({
        id: feed.id,
        name: feed.name,
        domain: feed.domain,
        hasCredentials: missingEnv.length === 0,
        missingEnv,
        selectionState: feed.selectionState ?? "configured",
        cadenceSec: feed.cadenceSec,
        freshnessWindowSec: feed.freshnessWindowSec,
        rights: feed.rights,
        state: "disabled",
        disabledReason: feed.disabled!.reason,
      });
    }
    return { schemaVersion: "2.0", instanceId, collectedAt, graph, feeds };
  });
}

/**
 * The segment-spine endpoints: routing outputs over bound situation effects
 *   GET /valhalla/exclusions.json · /segments/conditions.json
 * and the speed surface and operator status
 *   GET /segments.geojson · /segments/speed.csv · /segments/profiles.json ·
 *       /feeds/status
 * Records themselves leave through the record API (`api/routes.ts`). Every
 * route here reads in the request's scope.
 *
 * The routing outputs drop, in the public scope, a restricted source's rows
 * and rows whose licence is not public (`hydrateSegmentRows`).
 *
 * The speed surface (`/segments.geojson`, `/segments/speed.csv`) serves
 * `segment_speed`, a fused product: for a segment with a single contributing
 * source it is effectively that source's own reading. In the public scope a
 * speed any restricted source contributed to (`segment_speed.contributing`,
 * which a propagated estimate inherits from its measurement) is withheld:
 * `/segments.geojson` keeps the segment's geometry without speed properties,
 * `/segments/speed.csv` omits the row. A share-alike source is restricted, so
 * captured own/upstream permission IDs must also pass the current reviewed policy.
 * Missing permission evidence fails closed. The operator scope serves every speed.
 *
 * `/segments/profiles.json` serves the weekly profiles, each bucket recording
 * the sources it was built from (`segment_profile.contributing`). The public
 * scope omits a segment whose profile any restricted source contributed to, or
 * whose provenance is unrecorded;
 * the operator scope serves every profile.
 */
export function registerPublishRoutes(
  app: FastifyInstance,
  sql: Sql,
  statusStore: FeedStatusStore,
  catalog: Catalog,
): void {
  const db = runner(sql);

  app.get("/valhalla/exclusions.json", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const bbox = parseBbox(q.bbox);
    if (!bbox) return reply.status(400).send({ error: "bbox required: west,south,east,north" });
    const at = q.at ? new Date(q.at) : new Date();
    if (Number.isNaN(at.getTime())) {
      return reply.status(400).send({ error: "at must be an ISO 8601 timestamp" });
    }
    const raw = await readSegmentConditionRows(db, {
      at,
      bbox,
      resolverVersion: RESOLVER_VERSION,
    });
    const evaluatedAt = new Date();
    const scope = scopeOf(req);
    const rows = hydrateSegmentRows(raw, catalog, scope, await storedRestrictedOf(sql, raw, scope));
    const projected = segmentConditionsToJson(rows, at, {
      resolverVersion: RESOLVER_VERSION,
      evaluatedAt,
    });
    const exclusions = segmentConditionsToExclusions(projected.conditions, {
      activeAt: at,
      evaluatedAt,
    });
    reply.header("Content-Type", "application/json");
    const deadlines = projected.conditions.flatMap((condition) =>
      [
        condition.routing_evidence.fresh_until,
        condition.routing_evidence.expires_at,
        condition.routing_evidence.valid_to,
        condition.routing_evidence.next_transition_at,
      ]
        .filter((value): value is string => value != null)
        .map((value) => Date.parse(value))
        .filter(Number.isFinite),
    );
    const maxAge =
      deadlines.length === 0
        ? 0
        : Math.max(
            0,
            Math.min(90, Math.floor((Math.min(...deadlines) - evaluatedAt.getTime()) / 1000)),
          );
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
    const scope = scopeOf(req);
    const speedTable = speedTableForScope(scope);
    const typicalOkExpr =
      scope === "operator"
        ? "a.segment_id IS NOT NULL"
        : "a.segment_id IS NOT NULL AND conditions.flow_evidence_public(a.typical_contributing, a.typical_lineage_complete, a.typical_permission_licenses)";
    const trendOkExpr =
      scope === "operator"
        ? "a.segment_id IS NOT NULL"
        : "a.segment_id IS NOT NULL AND conditions.flow_evidence_public(a.trend_contributing, a.trend_lineage_complete, a.trend_permission_licenses)";
    const causeOkExpr =
      scope === "operator"
        ? "a.segment_id IS NOT NULL AND (a.cause_valid_until IS NULL OR a.cause_valid_until > now())"
        : "a.segment_id IS NOT NULL AND (a.cause_valid_until IS NULL OR a.cause_valid_until > now()) AND conditions.flow_evidence_public(a.typical_contributing, a.typical_lineage_complete, a.typical_permission_licenses) AND conditions.flow_evidence_public(a.cause_contributing, a.cause_lineage_complete, a.cause_permission_licenses)";
    const corridorPublicExpr =
      scope === "operator"
        ? "true"
        : "conditions.flow_evidence_public(c.contributing, c.lineage_complete, c.permission_licenses)";
    const corridorFreshExpr = corridorConstituentsFreshSql(scope, speedTable);

    const rawRows = await db.execute<
      Array<
        Omit<SegmentSpeedRow, "observedAt" | "irregularitySince"> & {
          observedAt?: string | Date | null;
          irregularitySince?: string | Date | null;
          anomalyValidUntil?: string | Date | null;
          causeValidUntil?: string | Date | null;
          permissionLicenses: string[] | null;
          typicalPermissionLicenses: string[] | null;
          trendPermissionLicenses: string[] | null;
          causePermissionLicenses: string[] | null;
        }
      >
    >(
      `SELECT s.segment_id AS "segmentId", s.dir, s.highway, s.ref,
              ST_AsGeoJSON(s.geom) AS geojson,
              sp.speed_ratio AS "speedRatio", sp.los, sp.confidence,
              sp.current_kph AS "currentKph", sp.free_flow_kph AS "freeFlowKph",
              sp.observed_at AS "observedAt", sp.permission_licenses AS "permissionLicenses",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) THEN a.typical_kph END AS "typicalKph",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) THEN a.typical_ratio END AS "typicalRatio",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) THEN a.projected_delay_sec END AS "projectedDelaySec",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) THEN a.delay_rate_sec_per_km END AS "delayRateSecPerKm",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) THEN a.holiday_adjusted END AS "holidayAdjusted",
              CASE WHEN sp.segment_id IS NOT NULL AND (${trendOkExpr}) THEN a.congestion_trend END AS "congestionTrend",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) THEN a.irregularity_level END AS "irregularityLevel",
              CASE WHEN sp.segment_id IS NOT NULL AND (${causeOkExpr}) THEN a.irregularity_cause END AS "irregularityCause",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) THEN a.irregularity_since END AS "irregularitySince",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) AND c.corridor_id IS NOT NULL THEN a.corridor_id END AS "corridorId",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) THEN a.valid_until END AS "anomalyValidUntil",
              CASE WHEN sp.segment_id IS NOT NULL AND (${causeOkExpr}) THEN a.cause_valid_until END AS "causeValidUntil",
              CASE WHEN sp.segment_id IS NOT NULL AND (${typicalOkExpr}) THEN a.typical_permission_licenses END AS "typicalPermissionLicenses",
              CASE WHEN sp.segment_id IS NOT NULL AND (${trendOkExpr}) THEN a.trend_permission_licenses END AS "trendPermissionLicenses",
              CASE WHEN sp.segment_id IS NOT NULL AND (${causeOkExpr}) THEN a.cause_permission_licenses END AS "causePermissionLicenses",
              COALESCE(sp.field_sources, jsonb_build_object('geometry', jsonb_build_array('openstreetmap')))
                || CASE WHEN sp.segment_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
                     'typical', CASE WHEN (${typicalOkExpr}) THEN a.field_sources -> 'typical' END,
                     'anomaly', CASE WHEN (${typicalOkExpr}) THEN a.field_sources -> 'anomaly' END,
                     'trend', CASE WHEN (${trendOkExpr}) THEN a.field_sources -> 'trend' END,
                     'cause', CASE WHEN (${causeOkExpr}) THEN a.field_sources -> 'cause' END
                   )) ELSE '{}'::jsonb END AS "fieldSources",
              COALESCE(sp.field_contributors, jsonb_build_object('geometry', conditions.flow_osm_credit()))
                || CASE WHEN sp.segment_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
                     'typical', CASE WHEN (${typicalOkExpr}) THEN a.field_contributors -> 'typical' END,
                     'anomaly', CASE WHEN (${typicalOkExpr}) THEN a.field_contributors -> 'anomaly' END,
                     'trend', CASE WHEN (${trendOkExpr}) THEN a.field_contributors -> 'trend' END,
                     'cause', CASE WHEN (${causeOkExpr}) THEN a.field_contributors -> 'cause' END
                   )) ELSE '{}'::jsonb END AS "fieldContributors",
              COALESCE(sp.field_lineage_complete, jsonb_build_object('geometry',true,'speed',sp.current_kph IS NULL,'freeFlow',sp.free_flow_kph IS NULL,'ratio',sp.speed_ratio IS NULL,'los',sp.los IS NULL,'confidence',sp.confidence IS NULL))
                || CASE WHEN sp.segment_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
                     'typical', CASE WHEN (${typicalOkExpr}) THEN a.field_lineage_complete -> 'typical' END,
                     'anomaly', CASE WHEN (${typicalOkExpr}) THEN a.field_lineage_complete -> 'anomaly' END,
                     'trend', CASE WHEN (${trendOkExpr}) THEN a.field_lineage_complete -> 'trend' END,
                     'cause', CASE WHEN (${causeOkExpr}) THEN a.field_lineage_complete -> 'cause' END
                   )) ELSE '{}'::jsonb END AS "fieldLineageComplete"
       FROM conditions.road_segment s
       LEFT JOIN ${speedTable} sp
         ON sp.segment_id = s.segment_id AND ${speedScopeClause(scope)}
       LEFT JOIN conditions.segment_anomaly a
         ON a.segment_id = s.segment_id
        AND a.scope = $5
        AND a.valid_until > now()
        AND (
          a.evaluated_speed_digest IS NULL
          OR (
            sp.speed_reading_digest = a.evaluated_speed_digest
            AND sp.speed_observed_at = a.evaluated_speed_at
          )
        )
       LEFT JOIN conditions.segment_corridor_anomaly c
         ON c.corridor_id = a.corridor_id
        AND c.scope = $5
        AND c.valid_until > now()
        AND (${corridorPublicExpr})
        AND (${corridorFreshExpr})
       WHERE s.geom && ST_MakeEnvelope($1, $2, $3, $4, 4326)
       ORDER BY s.segment_id
       LIMIT 20000`,
      [west, south, east, north, scope],
    );
    const rows: SegmentSpeedRow[] = rawRows.map((row) => ({
      ...row,
      observedAt: row.observedAt instanceof Date ? row.observedAt.toISOString() : row.observedAt,
      irregularitySince:
        row.irregularitySince instanceof Date
          ? row.irregularitySince.toISOString()
          : row.irregularitySince,
    }));
    const permissionLists: Array<string[] | null> = [];
    const deadlines: Array<string | Date | null | undefined> = [];
    for (const r of rawRows) {
      if (r.currentKph != null || r.los != null || r.freeFlowKph != null) {
        permissionLists.push(r.permissionLicenses);
      }
      if (r.typicalKph != null) permissionLists.push(r.typicalPermissionLicenses);
      if (r.congestionTrend != null) permissionLists.push(r.trendPermissionLicenses);
      if (r.irregularityCause != null) permissionLists.push(r.causePermissionLicenses);
      if (r.anomalyValidUntil != null) deadlines.push(r.anomalyValidUntil);
      if (r.causeValidUntil != null) deadlines.push(r.causeValidUntil);
    }
    reply.header("Content-Type", "application/geo+json");
    reply.header("Cache-Control", `public, max-age=${cacheMaxAgeSeconds(deadlines, 60)}`);
    reply.header("X-Data-License", capturedPermissionHeader(permissionLists, rawRows.length > 0));
    return reply.send(segmentsToGeoJSON(rows));
  });

  // Active unusual-traffic segment anomalies (subset of `/segments.geojson`
  // filtered to confirmed active irregularities, sorted by severity + delay).
  app.get("/segments/irregularities.geojson", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const bbox = q.bbox ? parseBbox(q.bbox) : null;
    if (q.bbox && !bbox) {
      return reply.status(400).send({ error: "bbox invalid: west,south,east,north" });
    }
    const minLevel = parseMinLevel(q.min_level);
    if (minLevel === "invalid") {
      return reply
        .status(400)
        .send({ error: `min_level must be one of: ${IRREGULARITY_LEVELS.join(", ")}` });
    }
    const cause = parseCause(q.cause);
    if (cause === "invalid") {
      return reply
        .status(400)
        .send({ error: `cause must be one of: ${IRREGULARITY_CAUSES.join(", ")}` });
    }
    const limit = parseLimit(q.limit, 5000, 20000);
    if (limit === "invalid") {
      return reply.status(400).send({ error: "limit must be a positive integer" });
    }

    const scope = scopeOf(req);
    const speedTable = speedTableForScope(scope);
    const typicalOkExpr =
      scope === "operator"
        ? "true"
        : "conditions.flow_evidence_public(a.typical_contributing, a.typical_lineage_complete, a.typical_permission_licenses)";
    const trendOkExpr =
      scope === "operator"
        ? "true"
        : "conditions.flow_evidence_public(a.trend_contributing, a.trend_lineage_complete, a.trend_permission_licenses)";
    const causeOkExpr =
      scope === "operator"
        ? "(a.cause_valid_until IS NULL OR a.cause_valid_until > now())"
        : "(a.cause_valid_until IS NULL OR a.cause_valid_until > now()) AND conditions.flow_evidence_public(a.cause_contributing, a.cause_lineage_complete, a.cause_permission_licenses)";
    const corridorPublicExpr =
      scope === "operator"
        ? "true"
        : "conditions.flow_evidence_public(c.contributing, c.lineage_complete, c.permission_licenses)";
    const corridorFreshExpr = corridorConstituentsFreshSql(scope, speedTable);

    const params: unknown[] = [scope];
    const wheres: string[] = [
      "a.scope = $1",
      "a.irregularity_level IS NOT NULL",
      "a.valid_until > now()",
      "(a.evaluated_speed_digest IS NULL OR (sp.speed_reading_digest = a.evaluated_speed_digest AND sp.speed_observed_at = a.evaluated_speed_at))",
      typicalOkExpr,
    ];
    if (bbox) {
      params.push(...bbox);
      const base = params.length - 3;
      wheres.push(
        `s.geom && ST_MakeEnvelope($${base}, $${base + 1}, $${base + 2}, $${base + 3}, 4326)`,
      );
    }
    if (minLevel) {
      params.push(allowedLevelsFromMin(minLevel));
      wheres.push(`a.irregularity_level = ANY($${params.length}::text[])`);
    }
    if (cause) {
      params.push(cause);
      wheres.push(`(${causeOkExpr}) AND a.irregularity_cause = $${params.length}`);
    }
    params.push(limit);
    const limitParam = params.length;

    const rawRows = await db.execute<
      Array<
        Omit<SegmentSpeedRow, "observedAt" | "irregularitySince"> & {
          observedAt?: string | Date | null;
          irregularitySince?: string | Date | null;
          anomalyValidUntil?: string | Date | null;
          causeValidUntil?: string | Date | null;
          permissionLicenses: string[] | null;
          typicalPermissionLicenses: string[] | null;
          trendPermissionLicenses: string[] | null;
          causePermissionLicenses: string[] | null;
        }
      >
    >(
      `SELECT s.segment_id AS "segmentId", s.dir, s.highway, s.ref,
              ST_AsGeoJSON(s.geom) AS geojson,
              sp.speed_ratio AS "speedRatio", sp.los, sp.confidence,
              sp.current_kph AS "currentKph", sp.free_flow_kph AS "freeFlowKph",
              sp.observed_at AS "observedAt", sp.permission_licenses AS "permissionLicenses",
              a.typical_kph AS "typicalKph",
              a.typical_ratio AS "typicalRatio",
              a.projected_delay_sec AS "projectedDelaySec",
              a.delay_rate_sec_per_km AS "delayRateSecPerKm",
              a.holiday_adjusted AS "holidayAdjusted",
              CASE WHEN (${trendOkExpr}) THEN a.congestion_trend END AS "congestionTrend",
              a.irregularity_level AS "irregularityLevel",
              CASE WHEN (${causeOkExpr}) THEN a.irregularity_cause END AS "irregularityCause",
              a.irregularity_since AS "irregularitySince",
              CASE WHEN c.corridor_id IS NOT NULL THEN a.corridor_id END AS "corridorId",
              a.valid_until AS "anomalyValidUntil",
              CASE WHEN (${causeOkExpr}) THEN a.cause_valid_until END AS "causeValidUntil",
              a.typical_permission_licenses AS "typicalPermissionLicenses",
              CASE WHEN (${trendOkExpr}) THEN a.trend_permission_licenses END AS "trendPermissionLicenses",
              CASE WHEN (${causeOkExpr}) THEN a.cause_permission_licenses END AS "causePermissionLicenses",
              COALESCE(sp.field_sources, jsonb_build_object('geometry', jsonb_build_array('openstreetmap')))
                || jsonb_strip_nulls(jsonb_build_object(
                     'typical', a.field_sources -> 'typical',
                     'anomaly', a.field_sources -> 'anomaly',
                     'trend', CASE WHEN (${trendOkExpr}) THEN a.field_sources -> 'trend' END,
                     'cause', CASE WHEN (${causeOkExpr}) THEN a.field_sources -> 'cause' END
                   )) AS "fieldSources",
              COALESCE(sp.field_contributors, jsonb_build_object('geometry', conditions.flow_osm_credit()))
                || jsonb_strip_nulls(jsonb_build_object(
                     'typical', a.field_contributors -> 'typical',
                     'anomaly', a.field_contributors -> 'anomaly',
                     'trend', CASE WHEN (${trendOkExpr}) THEN a.field_contributors -> 'trend' END,
                     'cause', CASE WHEN (${causeOkExpr}) THEN a.field_contributors -> 'cause' END
                   )) AS "fieldContributors",
              COALESCE(sp.field_lineage_complete, jsonb_build_object('geometry',true))
                || jsonb_strip_nulls(jsonb_build_object(
                     'typical', a.field_lineage_complete -> 'typical',
                     'anomaly', a.field_lineage_complete -> 'anomaly',
                     'trend', CASE WHEN (${trendOkExpr}) THEN a.field_lineage_complete -> 'trend' END,
                     'cause', CASE WHEN (${causeOkExpr}) THEN a.field_lineage_complete -> 'cause' END
                   )) AS "fieldLineageComplete"
       FROM conditions.segment_anomaly a
       JOIN conditions.road_segment s ON s.segment_id = a.segment_id
       JOIN ${speedTable} sp ON sp.segment_id = a.segment_id AND ${speedScopeClause(scope)}
       LEFT JOIN conditions.segment_corridor_anomaly c
         ON c.corridor_id = a.corridor_id
        AND c.scope = $1
        AND c.valid_until > now()
        AND (${corridorPublicExpr})
        AND (${corridorFreshExpr})
       WHERE ${wheres.join(" AND ")}
       ORDER BY ${LEVEL_RANK_SQL.replace("irregularity_level", "a.irregularity_level")} DESC,
                a.projected_delay_sec DESC NULLS LAST,
                a.segment_id ASC
       LIMIT $${limitParam}`,
      params,
    );

    const rows: SegmentSpeedRow[] = rawRows.map((row) => ({
      ...row,
      observedAt: row.observedAt instanceof Date ? row.observedAt.toISOString() : row.observedAt,
      irregularitySince:
        row.irregularitySince instanceof Date
          ? row.irregularitySince.toISOString()
          : row.irregularitySince,
    }));
    const permissionLists: Array<string[] | null> = [];
    const deadlines: Array<string | Date | null | undefined> = [];
    for (const r of rawRows) {
      permissionLists.push(r.permissionLicenses, r.typicalPermissionLicenses);
      if (r.congestionTrend != null) permissionLists.push(r.trendPermissionLicenses);
      if (r.irregularityCause != null) permissionLists.push(r.causePermissionLicenses);
      if (r.anomalyValidUntil != null) deadlines.push(r.anomalyValidUntil);
      if (r.causeValidUntil != null) deadlines.push(r.causeValidUntil);
    }
    reply.header("Content-Type", "application/geo+json");
    reply.header("Cache-Control", `public, max-age=${cacheMaxAgeSeconds(deadlines, 60)}`);
    reply.header("X-Data-License", capturedPermissionHeader(permissionLists, rawRows.length > 0));
    return reply.send(segmentsToGeoJSON(rows));
  });

  // Stitched multi-segment unusual-traffic corridors anchored at the downstream head.
  app.get("/segments/corridors.geojson", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const bbox = q.bbox ? parseBbox(q.bbox) : null;
    if (q.bbox && !bbox) {
      return reply.status(400).send({ error: "bbox invalid: west,south,east,north" });
    }
    const minLevel = parseMinLevel(q.min_level);
    if (minLevel === "invalid") {
      return reply
        .status(400)
        .send({ error: `min_level must be one of: ${IRREGULARITY_LEVELS.join(", ")}` });
    }
    const cause = parseCause(q.cause);
    if (cause === "invalid") {
      return reply
        .status(400)
        .send({ error: `cause must be one of: ${IRREGULARITY_CAUSES.join(", ")}` });
    }
    const limit = parseLimit(q.limit, 2000, 5000);
    if (limit === "invalid") {
      return reply.status(400).send({ error: "limit must be a positive integer" });
    }

    const scope = scopeOf(req);
    const speedTable = speedTableForScope(scope);
    const corridorOkExpr =
      scope === "operator"
        ? "true"
        : "conditions.flow_evidence_public(c.contributing, c.lineage_complete, c.permission_licenses)";
    const trendOkExpr =
      scope === "operator"
        ? "true"
        : "conditions.flow_evidence_public(c.trend_contributing, c.trend_lineage_complete, c.trend_permission_licenses)";
    const causeOkExpr =
      scope === "operator"
        ? "(c.cause_valid_until IS NULL OR c.cause_valid_until > now())"
        : "(c.cause_valid_until IS NULL OR c.cause_valid_until > now()) AND conditions.flow_evidence_public(c.cause_contributing, c.cause_lineage_complete, c.cause_permission_licenses)";
    const corridorFreshExpr = corridorConstituentsFreshSql(scope, speedTable);

    const params: unknown[] = [scope];
    const wheres: string[] = [
      "c.scope = $1",
      "c.valid_until > now()",
      corridorOkExpr,
      corridorFreshExpr,
    ];
    if (bbox) {
      params.push(...bbox);
      const base = params.length - 3;
      wheres.push(
        `c.geom && ST_MakeEnvelope($${base}, $${base + 1}, $${base + 2}, $${base + 3}, 4326)`,
      );
    }
    if (minLevel) {
      params.push(allowedLevelsFromMin(minLevel));
      wheres.push(`c.irregularity_level = ANY($${params.length}::text[])`);
    }
    if (cause) {
      params.push(cause);
      wheres.push(`(${causeOkExpr}) AND c.irregularity_cause = $${params.length}`);
    }
    params.push(limit);
    const limitParam = params.length;

    const rawRows = await db.execute<
      Array<
        Omit<CorridorAnomalyRow, "detectedAt" | "validUntil"> & {
          detectedAt: string | Date;
          validUntil: string | Date;
          causeValidUntil?: string | Date | null;
          permissionLicenses: string[] | null;
          trendPermissionLicenses: string[] | null;
          causePermissionLicenses: string[] | null;
        }
      >
    >(
      `SELECT c.corridor_id AS "corridorId",
              c.head_segment_id AS "headSegmentId",
              c.segment_ids AS "segmentIds",
              c.active_segment_ids AS "activeSegmentIds",
              c.segment_count AS "segmentCount",
              ST_AsGeoJSON(c.geom) AS geojson,
              c.highway, c.ref,
              c.road_class_tier AS "roadClassTier",
              c.length_m AS "lengthM",
              c.current_kph AS "currentKph",
              c.typical_kph AS "typicalKph",
              c.typical_ratio AS "typicalRatio",
              c.projected_delay_sec AS "projectedDelaySec",
              c.delay_rate_sec_per_km AS "delayRateSecPerKm",
              CASE WHEN (${trendOkExpr}) THEN c.congestion_trend END AS "congestionTrend",
              c.irregularity_level AS "irregularityLevel",
              CASE WHEN (${causeOkExpr}) THEN c.irregularity_cause END AS "irregularityCause",
              c.holiday_adjusted AS "holidayAdjusted",
              c.detected_at AS "detectedAt",
              c.valid_until AS "validUntil",
              CASE WHEN (${causeOkExpr}) THEN c.cause_valid_until END AS "causeValidUntil",
              c.permission_licenses AS "permissionLicenses",
              CASE WHEN (${trendOkExpr}) THEN c.trend_permission_licenses END AS "trendPermissionLicenses",
              CASE WHEN (${causeOkExpr}) THEN c.cause_permission_licenses END AS "causePermissionLicenses",
              jsonb_strip_nulls(jsonb_build_object(
                'geometry', c.field_sources -> 'geometry',
                'anomaly', c.field_sources -> 'anomaly',
                'trend', CASE WHEN (${trendOkExpr}) THEN c.field_sources -> 'trend' END,
                'cause', CASE WHEN (${causeOkExpr}) THEN c.field_sources -> 'cause' END
              )) AS "fieldSources",
              jsonb_strip_nulls(jsonb_build_object(
                'geometry', c.field_contributors -> 'geometry',
                'anomaly', c.field_contributors -> 'anomaly',
                'trend', CASE WHEN (${trendOkExpr}) THEN c.field_contributors -> 'trend' END,
                'cause', CASE WHEN (${causeOkExpr}) THEN c.field_contributors -> 'cause' END
              )) AS "fieldContributors",
              jsonb_strip_nulls(jsonb_build_object(
                'geometry', c.field_lineage_complete -> 'geometry',
                'anomaly', c.field_lineage_complete -> 'anomaly',
                'trend', CASE WHEN (${trendOkExpr}) THEN c.field_lineage_complete -> 'trend' END,
                'cause', CASE WHEN (${causeOkExpr}) THEN c.field_lineage_complete -> 'cause' END
              )) AS "fieldLineageComplete"
       FROM conditions.segment_corridor_anomaly c
       WHERE ${wheres.join(" AND ")}
       ORDER BY ${LEVEL_RANK_SQL.replace("irregularity_level", "c.irregularity_level")} DESC,
                c.projected_delay_sec DESC,
                c.corridor_id ASC
       LIMIT $${limitParam}`,
      params,
    );

    const rows: CorridorAnomalyRow[] = rawRows.map((r) => ({
      ...r,
      detectedAt: r.detectedAt instanceof Date ? r.detectedAt.toISOString() : r.detectedAt,
      validUntil: r.validUntil instanceof Date ? r.validUntil.toISOString() : r.validUntil,
    }));
    const permissionLists: Array<string[] | null> = [];
    const deadlines: Array<string | Date | null | undefined> = [];
    for (const r of rawRows) {
      permissionLists.push(r.permissionLicenses);
      if (r.congestionTrend != null) permissionLists.push(r.trendPermissionLicenses);
      if (r.irregularityCause != null) permissionLists.push(r.causePermissionLicenses);
      deadlines.push(r.validUntil);
      if (r.causeValidUntil != null) deadlines.push(r.causeValidUntil);
    }
    reply.header("Content-Type", "application/geo+json");
    reply.header("Cache-Control", `public, max-age=${cacheMaxAgeSeconds(deadlines, 60)}`);
    reply.header("X-Data-License", capturedPermissionHeader(permissionLists, rawRows.length > 0));
    return reply.send(corridorsToGeoJSON(rows));
  });

  // Routing feed for the OpenMapX `traffic.tar` writer: one row per directed
  // segment that HAS a measured/fused speed (public scope reads segment_speed_public).
  app.get("/segments/speed.csv", async (req, reply) => {
    const scope = scopeOf(req);
    const speedTable = speedTableForScope(scope);
    const rows = await db.execute<(SegmentSpeedCsvRow & { permissionLicenses: string[] | null })[]>(
      `SELECT rs.way_id AS "wayId", rs.dir, sp.current_kph AS "currentKph",
              sp.free_flow_kph AS "freeFlowKph", sp.los, sp.permission_licenses AS "permissionLicenses"
       FROM ${speedTable} sp
       JOIN conditions.road_segment rs USING (segment_id)
       WHERE sp.current_kph IS NOT NULL AND ${speedScopeClause(scope)}`,
    );
    reply.header("Content-Type", "text/csv");
    reply.header("Cache-Control", "public, max-age=60");
    reply.header(
      "X-Data-License",
      capturedPermissionHeader(
        rows.map((r) => r.permissionLicenses),
        rows.length > 0,
      ),
    );
    return reply.send(flowToSegmentSpeedCsv(rows));
  });

  // Weekly speed-profile export for the OpenMapX predicted-traffic baker,
  // which expands each segment into Valhalla's 2016 five-minute weekly buckets
  // and bakes them via `valhalla_add_predicted_traffic`. One entry per directed
  // segment that has at least one `segment_profile` bucket.
  //
  // `hourly[dow * 24 + tod_hour] = speed_kph` (null where no bucket exists)
  // is **Sunday-first (dow 0=Sun...6=Sat), in the segment's REGION-LOCAL
  // time** -- this is exactly Valhalla's own `DateTime::second_of_week`
  // bucket convention (source-verified), NOT UTC and NOT Monday-first. The baker indexes this array directly;
  // re-deriving a different week start on that side would silently shift
  // every region's rush hour.
  //
  // In the public scope a segment is omitted whole when any of its buckets was
  // built from a restricted source, or from no recorded source: `constrained_kph`
  // blends the daytime buckets, so a partial profile would still carry that
  // source's history.
  app.get("/segments/profiles.json", async (req, reply) => {
    const rows = await db.execute<SegmentProfileBucketRow[]>(
      `SELECT rs.segment_id AS "segmentId", rs.way_id AS "wayId", rs.dir,
              rs.free_flow_kph AS "freeFlowKph",
              sp.dow, sp.tod_hour AS "todHour", sp.speed_kph AS "speedKph",
              sp.contributing AS "nativeSources",sp.permission_licenses AS "permissionLicenses",
              sp.lineage_complete AND conditions.flow_receipt_permissions(sp.contributor_receipt_ids,sp.lineage_complete,${CONTRIBUTOR_RECEIPT_VERSION}) IS NOT NULL AS "lineageComplete",
              (SELECT conditions.flow_credit_union(jsonb_agg(r.contributors)) FROM unnest(sp.contributor_receipt_ids) ids
                JOIN conditions.contributor_receipt r ON r.id=ids AND r.version=${CONTRIBUTOR_RECEIPT_VERSION}) AS contributors
       FROM conditions.segment_profile sp
       JOIN conditions.road_segment rs USING (segment_id)
       WHERE ${profileScopeClause(scopeOf(req))}
       ORDER BY rs.segment_id`,
    );

    const bySegment = new Map<
      string,
      {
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
      let entry = bySegment.get(row.segmentId);
      if (!entry) {
        entry = {
          wayId: row.wayId,
          dir: row.dir,
          freeFlowKph: row.freeFlowKph,
          hourly: new Array<number | null>(168).fill(null),
          nativeSources: new Set(),
          contributors: new Map(),
          lineageComplete: true,
        };
        bySegment.set(row.segmentId, entry);
      }
      entry.hourly[row.dow * 24 + row.todHour] = row.speedKph;
      for (const source of row.nativeSources) entry.nativeSources.add(source);
      for (const credit of row.contributors) entry.contributors.set(JSON.stringify(credit), credit);
      entry.lineageComplete &&= row.lineageComplete;
    }

    const [osm] = await sql`SELECT conditions.flow_osm_credit() AS credits`;
    const segments = [...bySegment.values()].map(
      ({ wayId, dir, freeFlowKph, hourly, nativeSources, contributors, lineageComplete }) => {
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
          way_id: wayId,
          dir,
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
  // writer. In the public scope a restricted source's rows and rows whose
  // licence is not public are dropped; the operator scope routes on all. Only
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
    const rows = await readSegmentConditionRows(db, {
      at,
      ...(bbox ? { bbox } : {}),
      resolverVersion: RESOLVER_VERSION,
    });
    const scope = scopeOf(req);
    const served = hydrateSegmentRows(
      rows,
      catalog,
      scope,
      await storedRestrictedOf(sql, rows, scope),
    );
    const projected = segmentConditionsToJson(served, at, {
      resolverVersion: RESOLVER_VERSION,
      evaluatedAt: new Date(),
    });
    reply.header("Content-Type", "application/json");
    reply.header("Cache-Control", "public, max-age=60");
    const licenses = new Set(projected.conditions.map((c) => c.routing_evidence.source_license));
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
  );
}
