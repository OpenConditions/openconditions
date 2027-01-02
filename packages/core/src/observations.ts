import {
  FUSED_SOURCE_IDS,
  type Licensing,
  type PropertyEntry,
  qualifierKey,
  type Registry,
} from "@openconditions/model";
import { boundedPage } from "./bounded-page.js";
import { CONTRIBUTOR_RECEIPT_VERSION } from "./contributor-receipts.js";
import { HISTORY_JOINS, withEvidence } from "./db/records.js";
import { currentReadingClauses, readingColumns } from "./live-rows.js";
import { recordFromHistory } from "./observation-codec.js";
import type { QueryRunner } from "./query-runner.js";
import { pageOverBoth, receivedRelation } from "./received.js";
import {
  binder,
  derivedExit,
  inBox,
  readExit,
  type Scope,
  scopeClauses,
} from "./record-filters.js";
import { CROWD_SOURCE_ID } from "./record-namespace.js";
import { noneWithheld, receivedMayDerive } from "./source-exits.js";
import { validWhilePolled, withPolledValidity } from "./validity.js";

type Rec = Record<string, unknown>;

export { CONTRIBUTOR_RECEIPT_VERSION } from "./contributor-receipts.js";

/**
 * The properties that get a fused row: those a feature of a linkable kind
 * can carry, where several sources may describe one thing, and those the
 * crowd reports, whose rows sit beside a feed's. Anything else (traffic
 * readings of a measurement site, which never links) has exactly one source
 * per subject, so a fused row would only copy it.
 */
export function fusableProperties(registry: Registry): Set<string> {
  const linkable = new Set(
    registry
      .kinds("feature")
      .filter((k) => k.linking !== undefined)
      .map((k) => k.code),
  );
  const kindsOf = (spec: SubjectKinds) => subjectKinds(registry, spec);
  return new Set(
    registry
      .properties()
      .filter(
        (p) =>
          p.crowd !== undefined ||
          p.subjects.some(
            (s) => s.kind === "feature" && kindsOf(s).some((k) => linkable.has(k.code)),
          ),
      )
      .map((p) => p.code),
  );
}

type SubjectKinds = { featureKinds?: readonly string[]; traits?: readonly string[] };

const subjectKinds = (registry: Registry, spec: SubjectKinds) =>
  spec.featureKinds === undefined && spec.traits === undefined
    ? registry.kinds("feature")
    : registry
        .kinds("feature")
        .filter(
          (k) =>
            spec.featureKinds?.includes(k.code) || spec.traits?.some((t) => k.traits?.includes(t)),
        );

/**
 * The feature kinds a fusable property can be about: only their canonical
 * features ever hold a fused row, so a write of any other kind (a flow poll's
 * measurement sites) has none to refresh.
 */
export function fusableFeatureKinds(registry: Registry): Set<string> {
  const fusable = fusableProperties(registry);
  return new Set(
    registry
      .properties()
      .filter((p) => fusable.has(p.code))
      .flatMap((p) => p.subjects.filter((s) => s.kind === "feature"))
      .flatMap((s) => subjectKinds(registry, s).map((k) => k.code)),
  );
}

/** The confidence classes a reading's quality can state, lowest first. */
export const CONFIDENCE_LEVELS = ["low", "nominal", "high"] as const;

export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];

/** Where a confidence fraction enters each class above the lowest: FIRMS's MODIS classes. */
const CONFIDENCE_FLOOR: Record<Exclude<ConfidenceLevel, "low">, number> = {
  nominal: 0.3,
  high: 0.8,
};

/**
 * The WHERE clause that leaves out the readings of the latest-reading table
 * aliased `t` whose stated confidence is below `min`, or undefined when
 * nothing is below it. A `quality.confidence` fraction is classed as FIRMS
 * classes MODIS percentages: below 0.3 low, below 0.8 nominal, else high. A
 * `quality.supplierCode` of low, nominal or high (VIIRS's words, or their
 * initials) is its own class. A reading that states neither is kept. `json`
 * is the column its quality is read from.
 */
export function minConfidenceClause(
  t: string,
  min: ConfidenceLevel,
  p: (value: unknown) => string,
  json: "reading" | "record" = "reading",
): string | undefined {
  if (min === "low") return undefined;
  const below = CONFIDENCE_LEVELS.slice(0, CONFIDENCE_LEVELS.indexOf(min));
  const codes = below.flatMap((level) => [level, level.charAt(0)]);
  return `((${t}.${json} #>> '{quality,confidence}')::float8 < ${p(CONFIDENCE_FLOOR[min])}) IS NOT TRUE
     AND (lower(${t}.${json} #>> '{quality,supplierCode}') = ANY(${p(codes)}::text[])) IS NOT TRUE`;
}

export interface LatestObservationQuery {
  scope: Scope;
  /** west, south, east, north. */
  bbox?: [number, number, number, number];
  properties?: readonly string[];
  /** Only properties of this domain. */
  domain?: string;
  sources?: readonly string[];
  origins?: readonly string[];
  /**
   * The canonical view: the fused row of every fusable property of a
   * feature (in public scope the public fusion, `fused_public`; for the
   * operator the fusion of every source, `@fused`) and the per-source rows
   * of the others, and every reading of a subject that is not a feature (a
   * place: fusion does not cover it). Otherwise per-source and crowd rows,
   * and no fused row.
   */
  canonical?: boolean;
  /** The instant readings are current at: not past their expiry. Default now. */
  at?: Date;
  /** Only readings in effect from this instant on (their phenomenon started then or later). */
  since?: Date;
  /** Leave out readings whose stated confidence is below this class ({@link minConfidenceClause}). */
  minConfidence?: ConfidenceLevel;
  /** The `next` of the previous page. */
  cursor?: string;
  limit: number;
}

export interface LatestObservationPage {
  records: Rec[];
  /** The cursor of the next page; null when this page is the last. */
  next: string | null;
}

/**
 * The reading in effect of every series matching `q`, one keyset page: this
 * instance's own ordered by series id, then those received from peers. The
 * series id is the cursor because a series keeps
 * it for life while its reading (and so the record id) moves on with every
 * poll. A page can be short, or empty, and still have a `next`: one read looks
 * through a bounded number of series ({@link boundedPage}). Use one snapshot for both origins on a page. A new request can
 * see a different origin. A crowd reading carries its evidence summary; one whose evidence
 * expired or was negated is no longer current. A polled feed's reading of a
 * change-only property, and a fusion of such readings, carries the validity
 * its sources' polling gives it (`withPolledValidity`): their polling now,
 * whatever `at` the read asks for.
 */
export async function listLatestObservations(
  db: QueryRunner,
  registry: Registry,
  q: LatestObservationQuery,
): Promise<LatestObservationPage> {
  const page = await pageOverBoth(
    q.cursor,
    q.limit,
    (cursor, limit) => ownReadingPage(db, registry, { ...q, cursor, limit }),
    (cursor, limit) => receivedReadingPage(db, registry, { ...q, cursor, limit }),
  );
  return { records: page.rows, next: page.next };
}

type PagedQuery = Omit<LatestObservationQuery, "cursor"> & { cursor: string | undefined };

/** The properties a query asks for, by name and by domain; undefined for every one. */
function propertiesOf(
  registry: Registry,
  q: Pick<LatestObservationQuery, "properties" | "domain">,
): string[] | undefined {
  const named = q.properties?.length ? [...q.properties] : undefined;
  if (q.domain === undefined) return named;
  const inDomain = registry
    .properties()
    .filter((e) => e.domain === q.domain)
    .map((e) => e.code);
  return named ? named.filter((c) => inDomain.includes(c)) : inDomain;
}

/** One page of the readings received from peers that match `q`. Nothing here is fused with them. */
async function receivedReadingPage(
  db: QueryRunner,
  registry: Registry,
  q: PagedQuery,
): Promise<{ rows: Rec[]; next: string | null }> {
  const params: unknown[] = [(q.at ?? new Date()).toISOString()];
  const p = binder(params);
  const clauses = scopeClauses("observation", "l", q.scope);
  if (q.bbox) clauses.push(inBox("l.geom", q.bbox, p));
  const properties = propertiesOf(registry, q);
  if (properties) clauses.push(`l.property = ANY(${p(properties)}::text[])`);
  if (q.sources?.length) clauses.push(`l.source_id = ANY(${p([...q.sources])}::text[])`);
  if (q.origins?.length) clauses.push(`l.origin = ANY(${p([...q.origins])}::text[])`);
  if (q.since !== undefined) {
    clauses.push(`l.effective_from >= ${p(q.since.toISOString())}::timestamptz`);
  }
  const confident = q.minConfidence && minConfidenceClause("l", q.minConfidence, p, "record");
  if (confident) clauses.push(confident);
  if (q.cursor !== undefined) clauses.push(`l.ref > ${p(q.cursor)}::bigint`);
  const rows = await db.execute<{ ref: string; record: Rec }[]>(
    `SELECT l.ref::text AS ref, l.record FROM ${receivedRelation.observation("$1", readExit(q.scope))} l
      WHERE ${clauses.join(" AND ")}
      ORDER BY l.ref LIMIT ${p(q.limit + 1)}`,
    params,
  );
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    rows: page.map((r) => r.record),
    next: rows.length > q.limit && last !== undefined ? last.ref : null,
  };
}

async function ownReadingPage(
  db: QueryRunner,
  registry: Registry,
  q: PagedQuery,
): Promise<{ rows: Rec[]; next: string | null }> {
  const params: unknown[] = [];
  const p = binder(params);
  // What an index serves chooses the series to look at.
  const walked: string[] = [];
  if (q.bbox) walked.push(inBox("l.geom", q.bbox, p));
  const properties = propertiesOf(registry, q);
  if (properties) walked.push(`l.property = ANY(${p(properties)}::text[])`);
  // Crowd readings all have the one source, which an index finds.
  const crowdOnly = q.origins?.length && q.origins.every((origin) => origin === "crowd");
  if (crowdOnly && q.sources?.length && !q.sources.includes(CROWD_SOURCE_ID)) {
    return { rows: [], next: null };
  }
  const sources = crowdOnly ? [CROWD_SOURCE_ID] : q.sources;
  if (sources?.length) walked.push(`l.source_id = ANY(${p([...sources])}::text[])`);
  if (q.cursor !== undefined) walked.push(`l.series_id > ${p(q.cursor)}::bigint`);
  // For one source, its constant id preserves series order and lets the
  // (source_id, series_id) index start at that feed. Keep the original order
  // when PostgreSQL can intersect the source index with another filter's index.
  const order =
    sources?.length === 1 && !q.bbox && !properties && q.since === undefined
      ? "l.source_id, l.series_id"
      : "l.series_id";
  const series = (columns: string) =>
    `SELECT ${columns} FROM conditions.observation_latest l
      ${walked.length > 0 ? `WHERE ${walked.join(" AND ")}` : ""} ORDER BY ${order}`;
  const walkParams = [...params];
  const clauses = currentReadingClauses("l", p((q.at ?? new Date()).toISOString()), q.scope);
  if (q.canonical) {
    // Fusion covers features only: a place's readings, crowd ones among
    // them, have no fused row to stand for them and are served as they are.
    // The scope's clauses leave the one fused row the scope reads.
    const fusable = [...fusableProperties(registry)];
    clauses.push(
      `(l.source_id = ANY(${p([...FUSED_SOURCE_IDS])}::text[]) OR l.subject_kind <> 'feature'
         OR (l.property <> ALL(${p(fusable)}::text[]) AND l.source_id <> ${p(CROWD_SOURCE_ID)}))`,
    );
  } else {
    clauses.push(`l.source_id <> ALL(${p([...FUSED_SOURCE_IDS])}::text[])`);
  }
  if (q.origins?.length && !crowdOnly) {
    clauses.push(`l.template #>> '{provenance,origin}' = ANY(${p([...q.origins])}::text[])`);
  }
  if (q.since !== undefined) {
    clauses.push(`l.effective_from >= ${p(q.since.toISOString())}::timestamptz`);
  }
  const confident = q.minConfidence && minConfidenceClause("l", q.minConfidence, p);
  if (confident) clauses.push(confident);
  const page = await boundedPage<Rec>(q.limit, {
    matches: (most) =>
      db.execute<Rec[]>(
        `SELECT l.series_id::text AS series_id, ${readingColumns("l")}
           FROM (${series("l.*")} LIMIT ${most}) l
          WHERE ${clauses.join(" AND ")}
          ORDER BY ${order} LIMIT ${q.limit + 1}`,
        params,
      ),
    lastOf: async (most) => {
      const [last] = await db.execute<{ series_id: string }[]>(
        `${series("l.series_id::text AS series_id")} OFFSET ${most - 1} LIMIT 1`,
        walkParams,
      );
      return last?.series_id;
    },
    keyOf: (row) => String(row["series_id"]),
  });
  return {
    rows: await withPolledValidity(db, registry, page.rows.map(withEvidence)),
    next: page.next,
  };
}

/** The most cells a grid read may cover: past it, a coarser cell is asked for. */
export const MAX_GRID_CELLS = 50_000;

/** The cells, aligned on multiples of `cellDeg` from 0°, that `bbox` touches. */
export function gridCellCount(bbox: readonly [number, number, number, number], cellDeg: number) {
  const [w, s, e, n] = bbox;
  const span = (lo: number, hi: number) => Math.floor(hi / cellDeg) - Math.floor(lo / cellDeg) + 1;
  return span(w, e) * span(s, n);
}

/** The provenance a grid read judges a source's readings by: the licences they carry. */
export interface GridProvenance {
  attribution: { license: string };
  upstream?: { license?: string }[];
}

export interface GridQuery {
  scope: Scope;
  property: string;
  /** west, south, east, north. */
  bbox: [number, number, number, number];
  /** The cell size in degrees. */
  cellDeg: number;
  /** Only readings in effect from this instant on. */
  since: Date;
  sources?: readonly string[];
  /** Count no reading whose stated confidence is below this class ({@link minConfidenceClause}). */
  minConfidence?: ConfidenceLevel;
  /** The instant readings are current at. Default now. */
  at?: Date;
  /** Whether readings of this provenance may be counted (the licence egress); default all. */
  admits?: (provenance: GridProvenance) => boolean;
}

/** Captured display credit, intentionally distinct from the model's rights attribution. */
export interface Contributor {
  sourceId: string;
  name: string;
  url?: string;
  licensing?: Licensing;
  attributionText?: string;
  publisher?: { name: string; url?: string };
  notes?: string;
  retrievedAt?: string;
}

export interface Grid {
  /** Each cell with a reading: its centre's longitude and latitude, the count, sum and maximum. */
  cells: [number, number, number, number, number][];
  /** The sources counted, sorted. */
  sources: string[];
  /** Admitted native suppliers and captured known credits, sorted in the same cell order. */
  cell_contributors: {
    longitude: number;
    latitude: number;
    native_sources: string[];
    sources?: string[];
    contributors?: Contributor[];
    lineage_complete: boolean;
  }[];
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/**
 * The current numeric readings of one property in `bbox`, counted, summed
 * and maximised per cell of `cellDeg` degrees: a world of fire pixels as a
 * few thousand cells instead of hundreds of thousands of readings. A reading
 * falls in the cell of its geometry's point on surface. A cell is a product of
 * the readings in it: a source that may not be worked into what the scope reads
 * has none counted, and a reading a peer sent is held to what it states of its
 * own rights besides. `admits` decides on top, as it would on what is served.
 * What a peer sent is credited by the provenance it came with.
 */
export async function readGrid(db: QueryRunner, q: GridQuery): Promise<Grid> {
  const params: unknown[] = [(q.at ?? new Date()).toISOString()];
  const p = binder(params);
  const cell = `${p(q.cellDeg)}::float8`;
  const product = derivedExit(q.scope);
  const derivable = noneWithheld("l.source_id", product);
  const clauses = [
    ...currentReadingClauses("l", "$1", q.scope),
    derivable,
    `l.source_id <> ALL(${p([...FUSED_SOURCE_IDS])}::text[])`,
    `l.property = ${p(q.property)}`,
    "l.value_num IS NOT NULL",
    `l.effective_from >= ${p(q.since.toISOString())}::timestamptz`,
    inBox("l.geom", q.bbox, p),
  ];
  if (q.sources?.length) clauses.push(`l.source_id = ANY(${p([...q.sources])}::text[])`);
  const confident = q.minConfidence && minConfidenceClause("l", q.minConfidence, p);
  if (confident) clauses.push(confident);
  const received = [
    ...scopeClauses("observation", "l", q.scope),
    derivable,
    receivedMayDerive("(l.template -> 'provenance')", product),
    `l.property = ${p(q.property)}`,
    "l.value_num IS NOT NULL",
    `l.effective_from >= ${p(q.since.toISOString())}::timestamptz`,
    inBox("l.geom", q.bbox, p),
    ...(q.sources?.length ? [`l.source_id = ANY(${p([...q.sources])}::text[])`] : []),
    ...[(q.minConfidence && minConfidenceClause("l", q.minConfidence, p, "record")) || "true"],
  ];
  const rows = await db.execute<
    {
      x: number;
      y: number;
      source_id: string;
      provenance: GridProvenance;
      contributors: Contributor[] | null;
      n: number;
      sum: number;
      max: number;
    }[]
  >(
    `WITH grouped AS (SELECT floor(ST_X(pt.g) / ${cell})::int AS x, floor(ST_Y(pt.g) / ${cell})::int AS y,
            l.source_id, l.contributor_receipt_id,
            jsonb_build_object(
              'attribution', l.template #> '{provenance,attribution}',
              'upstream', COALESCE(l.template #> '{provenance,upstream}', '[]'::jsonb)
            ) AS provenance,
            l.received, count(*)::int AS n, sum(l.value_num)::float8 AS sum,
            max(l.value_num)::float8 AS max
       FROM (SELECT l.geom, l.source_id, l.contributor_receipt_id, l.template, l.value_num,
                    false AS received
               FROM conditions.observation_latest l WHERE ${clauses.join(" AND ")}
             UNION ALL
             SELECT l.geom, l.source_id, NULL, l.template, l.value_num, true
               FROM ${receivedRelation.observation("$1", product)} l WHERE ${received.join(" AND ")}) l
       CROSS JOIN LATERAL (SELECT ST_PointOnSurface(l.geom) AS g) pt
      GROUP BY 1, 2, 3, 4, 5, 6)
      SELECT grouped.*, CASE WHEN grouped.received THEN NULLIF(conditions.flow_credit(
               grouped.source_id, grouped.provenance -> 'attribution', grouped.provenance -> 'upstream'),
               '[]'::jsonb) ELSE receipts.contributors END AS contributors
        FROM grouped
        LEFT JOIN conditions.contributor_receipt receipts
          ON receipts.id = grouped.contributor_receipt_id AND receipts.version = ${CONTRIBUTOR_RECEIPT_VERSION}`,
    params,
  );
  const cells = new Map<string, [number, number, number, number, number]>();
  const sources = new Set<string>();
  const lineage = new Map<string, Map<string, Contributor>>();
  const nativeSources = new Map<string, Set<string>>();
  const complete = new Map<string, boolean>();
  for (const r of rows) {
    if (q.admits !== undefined && !q.admits(r.provenance)) continue;
    sources.add(r.source_id);
    const key = `${r.x},${r.y}`;
    const natives = nativeSources.get(key) ?? new Set<string>();
    natives.add(r.source_id);
    nativeSources.set(key, natives);
    complete.set(key, (complete.get(key) ?? true) && r.contributors != null);
    let credits = lineage.get(key);
    if (credits === undefined) {
      credits = new Map();
      lineage.set(key, credits);
    }
    for (const credit of r.contributors ?? []) credits.set(JSON.stringify(credit), credit);
    const held = cells.get(key);
    if (held === undefined) {
      cells.set(key, [
        round6((r.x + 0.5) * q.cellDeg),
        round6((r.y + 0.5) * q.cellDeg),
        r.n,
        r.sum,
        r.max,
      ]);
    } else {
      held[2] += r.n;
      held[3] += r.sum;
      held[4] = Math.max(held[4], r.max);
    }
  }
  return {
    cells: [...cells.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    sources: [...sources].sort(),
    cell_contributors: [...cells.entries()]
      .sort(([, a], [, b]) => a[0] - b[0] || a[1] - b[1])
      .map(([key, cell]) => {
        const contributors = [...(lineage.get(key)?.values() ?? [])];
        return {
          longitude: cell[0],
          latitude: cell[1],
          native_sources: [...(nativeSources.get(key) ?? [])].sort(),
          lineage_complete: complete.get(key) ?? false,
          ...(contributors.length > 0
            ? {
                sources: [...new Set(contributors.map((credit) => credit.sourceId))].sort(),
                contributors,
              }
            : {}),
        };
      }),
  };
}

/** How a series read is resolved: raw readings, or hourly or daily rollups. */
export type SeriesResolution = "raw" | "hourly" | "daily";

const DAY_MS = 86_400_000;

/**
 * The resolution a series read uses: the one asked for, if the property
 * keeps it; otherwise raw readings while `from` is within the property's raw
 * retention (or the property keeps raw readings for good), else its rollup.
 * One read is one resolution, so a range that starts before the retention
 * reads rollups throughout. Undefined when the property keeps no rollup of
 * the period asked for.
 */
export function seriesResolution(
  entry: Pick<PropertyEntry, "retention">,
  opts: { from: Date; now: Date; requested?: SeriesResolution },
): SeriesResolution | undefined {
  const rollup = entry.retention?.rollup?.period;
  if (opts.requested !== undefined) {
    return opts.requested === "raw" || opts.requested === rollup ? opts.requested : undefined;
  }
  const rawDays = entry.retention?.rawDays;
  if (rawDays === undefined || rollup === undefined) return "raw";
  return opts.from.getTime() >= opts.now.getTime() - rawDays * DAY_MS ? "raw" : rollup;
}

/** What names one series: a subject key, a property, its qualifiers and, where needed, the source. */
export interface SeriesSelector {
  scope: Scope;
  subjectKey: string;
  property: string;
  qualifiers?: Rec;
  /** Needed only where several sources report on one subject. */
  sourceId?: string;
}

export interface SeriesQuery {
  from: Date;
  to: Date;
  resolution?: SeriesResolution;
  /** The `next` of the previous page. */
  cursor?: string;
  limit: number;
  /** The clock retention is measured from. Default now. */
  now?: Date;
}

/** One hourly or daily aggregate of a series. */
export interface SeriesRollup {
  start: string;
  end: string;
  sampleCount: number;
  min: number;
  max: number;
  mean: number;
  unit?: string;
  histogram?: { binWidth: number; bins: number[]; counts: number[] };
  /** Exact captured publisher/rights snapshots of the samples summarized here. */
  provenance: Rec[];
  lineageComplete: boolean;
}

export interface SeriesFound {
  status: "found";
  series: {
    subjectKey: string;
    property: string;
    qualifierKey: string;
    sourceId: string;
  };
  resolution: SeriesResolution;
  /** Raw readings, oldest first, rebuilt as the records they were written from. */
  records?: Rec[];
  rollups?: SeriesRollup[];
  /**
   * With rollups, the instant up to which periods are summarised: a later one is
   * not there yet, rather than without readings. Absent before the first is.
   */
  through?: string;
  next: string | null;
}

export type SeriesRead =
  | SeriesFound
  | { status: "none" }
  | { status: "ambiguous"; sources: string[] }
  | { status: "no_rollup"; property: string }
  /** The cursor is not one a page of this series at this resolution was given out with. */
  | { status: "no_such_page" }
  /** A series kept as its reading in effect only (a lane's, or one a peer sends): it has no range to read. */
  | { status: "no_history"; property: string };

const iso = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).toISOString();

/**
 * One series over [from, to): its raw readings, oldest first, or its hourly
 * or daily rollups (see {@link seriesResolution}), a page at a time. A raw
 * page's cursor includes start, issue time and retention class, a
 * rollup page's the last period's start. A fused row keeps no history, so it
 * is never a series here. A polled feed's raw reading of a change-only
 * property is valid until the next change of its series, the one in effect
 * as long as its source's polling gives it (`withPolledValidity`). A source
 * whose data may not be kept has no history to read.
 */
export async function readSeries(
  db: QueryRunner,
  registry: Registry,
  selector: SeriesSelector,
  q: SeriesQuery,
): Promise<SeriesRead> {
  const entry = registry.property(selector.property);
  if (entry === undefined) return { status: "none" };
  const qualifiers = qualifierKey(selector.qualifiers);
  const candidates = await db.execute<
    { series_id: string; source_id: string; retention_days: number | null }[]
  >(
    `SELECT l.series_id::text AS series_id, l.source_id, l.retention_days
       FROM conditions.observation_latest l
      WHERE l.subject_key = $1 AND l.property = $2 AND l.qualifier_key = $3
        AND l.source_id <> ALL($4::text[]) AND ($5::text IS NULL OR l.source_id = $5)
        AND ${[...scopeClauses("observation", "l", selector.scope), noneWithheld("l.source_id", "keep")].join(" AND ")}
      ORDER BY l.source_id`,
    [
      selector.subjectKey,
      selector.property,
      qualifiers,
      [...FUSED_SOURCE_IDS],
      selector.sourceId ?? null,
    ],
  );
  if (candidates.length === 0) {
    // A peer's reading is kept as the one in effect only: it is no history to read here.
    const [received] = await db.execute<{ one: number }[]>(
      `SELECT 1 AS one FROM ${receivedRelation.observation("$1", readExit(selector.scope))} l
        WHERE l.subject_key = $2 AND l.property = $3 AND l.qualifier_key = $4
          AND ($5::text IS NULL OR l.source_id = $5)
          AND ${scopeClauses("observation", "l", selector.scope).join(" AND ")} LIMIT 1`,
      [
        (q.now ?? new Date()).toISOString(),
        selector.subjectKey,
        selector.property,
        qualifiers,
        selector.sourceId ?? null,
      ],
    );
    return received === undefined
      ? { status: "none" }
      : { status: "no_history", property: entry.code };
  }
  if (candidates.length > 1) {
    return { status: "ambiguous", sources: candidates.map((c) => c.source_id) };
  }
  const [series] = candidates as [(typeof candidates)[number]];
  // A series without a retention keeps no readings beyond the one in effect,
  // nor does one whose property has since become latest-only: its row keeps
  // the class it was written with until its next reading.
  if (series.retention_days === null || entry.retention?.latestOnly) {
    return { status: "no_history", property: entry.code };
  }
  const now = q.now ?? new Date();
  const cursor = q.cursor === undefined ? undefined : seriesCursor(q.cursor);
  if (q.cursor !== undefined && (!cursor || (q.resolution && q.resolution !== cursor.resolution))) {
    return { status: "no_such_page" };
  }
  // Pin the representation across pages, but re-evaluate retention at the current clock.
  const resolution = seriesResolution(entry, {
    from: q.from,
    now,
    requested: cursor?.resolution ?? q.resolution,
  });
  if (resolution === undefined) return { status: "no_rollup", property: entry.code };
  const found: SeriesFound = {
    status: "found",
    series: {
      subjectKey: selector.subjectKey,
      property: entry.code,
      qualifierKey: qualifiers,
      sourceId: series.source_id,
    },
    resolution,
    next: null,
  };
  const from = q.from.toISOString();
  const to = q.to.toISOString();
  if (resolution === "raw") {
    // A reading is served while it is inside the property's current raw
    // retention. Each reading stays in the partition of the class it was
    // written under, which drops it when that class's days are over, so after
    // a retention change one may still be stored past the current window:
    // it is not served. A reading of another class inside the window is.
    const rawDays = entry.retention?.rawDays ?? 0;
    const retainedFrom = rawDays > 0 ? now.getTime() - rawDays * DAY_MS : -Infinity;
    const rawFrom = retainedFrom > q.from.getTime() ? new Date(retainedFrom).toISOString() : from;
    const supersededAt =
      entry.retention?.changeOnly !== true
        ? "NULL::timestamptz"
        : `(SELECT min(n.phenomenon_start) FROM conditions.observation n
             WHERE n.series_id = o.series_id AND n.phenomenon_start > o.phenomenon_start)`;
    // The cursor binds as text: a client serialising a timestamptz parameter
    // through a Date cannot carry the `-infinity` of a reading that is no forecast.
    const rows = await db.execute<
      (Rec & {
        template: Rec;
        payload_hashes: string[] | null;
        superseded_at: Date | string | null;
      })[]
    >(
      `SELECT o.*, d.template, a.payload_hashes, receipt.provenance AS captured_provenance,
              to_char(o.phenomenon_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_start,
              CASE WHEN o.issued_at = '-infinity' THEN '-infinity'
                ELSE to_char(o.issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS cursor_issue,
              ${supersededAt} AS superseded_at
         FROM conditions.observation o
         ${HISTORY_JOINS}
        WHERE o.series_id = $1 AND o.phenomenon_start >= $2 AND o.phenomenon_start < $3
          AND ($4::text IS NULL
            OR (o.phenomenon_start, o.issued_at, o.retention_days)
              > ($4::text::timestamptz, $5::text::timestamptz, $6::smallint))
        ORDER BY o.phenomenon_start, o.issued_at, o.retention_days
        LIMIT $7`,
      [
        series.series_id,
        rawFrom,
        to,
        cursor?.start ?? null,
        cursor?.issue ?? null,
        cursor?.days ?? null,
        q.limit + 1,
      ],
    );
    const page = rows.slice(0, q.limit);
    // A polled feed's change-only reading held until the next change; the
    // one in effect, while its source polls.
    found.records = await withPolledValidity(
      db,
      registry,
      page.map(({ superseded_at, ...row }) => {
        const record = recordFromHistory(registry, row.template, row, row.payload_hashes ?? []);
        return superseded_at !== null &&
          record["validUntil"] === undefined &&
          validWhilePolled(registry, record)
          ? { ...record, validUntil: iso(superseded_at) }
          : record;
      }),
    );
    const last = page.at(-1);
    if (rows.length > q.limit && last !== undefined) {
      found.next = `raw|${last["cursor_start"]}|${last["cursor_issue"]}|${last["retention_days"]}`;
    }
    return found;
  }
  const hourly = resolution === "hourly";
  // Read first: a period that closes in between is then there without being named, never the reverse.
  const [closed] = await db.execute<{ through: Date | string | null }[]>(
    `SELECT finalized_before AS through FROM conditions.observation_rollup_progress
      WHERE period = $1`,
    [resolution],
  );
  if (closed?.through != null) found.through = iso(closed.through);
  const rows = await db.execute<Rec[]>(
    hourly
      ? `SELECT hour_utc AS start, sample_count, bins, counts, min, max, mean, contributor_receipt_ids, lineage_complete
           FROM conditions.observation_rollup_hourly
          WHERE series_id = $1 AND hour_utc >= $2 AND hour_utc < $3
            AND ($4::timestamptz IS NULL OR hour_utc > $4)
          ORDER BY hour_utc LIMIT $5`
      : `SELECT day_utc::text AS start, sample_count, min, max, mean, contributor_receipt_ids, lineage_complete
           FROM conditions.observation_rollup_daily
          WHERE series_id = $1
            AND day_utc >= ($2::timestamptz AT TIME ZONE 'UTC')
            AND day_utc < ($3::timestamptz AT TIME ZONE 'UTC')
            AND ($4::timestamptz IS NULL OR day_utc > ($4::timestamptz AT TIME ZONE 'UTC'))
          ORDER BY day_utc LIMIT $5`,
    [series.series_id, from, to, cursor?.start ?? null, q.limit + 1],
  );
  const page = rows.slice(0, q.limit);
  const ids = [
    ...new Set(page.flatMap((r) => (r["contributor_receipt_ids"] as string[] | null) ?? [])),
  ];
  const receipts =
    ids.length === 0
      ? []
      : await db.execute<{ id: string; provenance: Rec }[]>(
          `SELECT id, provenance FROM conditions.contributor_receipt WHERE id = ANY($1::text[]) AND version = $2 AND provenance IS NOT NULL`,
          [ids, CONTRIBUTOR_RECEIPT_VERSION],
        );
  const captured = new Map(receipts.map((r) => [r.id, r.provenance]));
  const period = hourly ? 3_600_000 : DAY_MS;
  const unit = entry.result.type === "quantity" ? entry.result.unit : undefined;
  const histogram = entry.retention?.rollup;
  const binWidth = histogram && "histogram" in histogram ? histogram.histogram.binWidth : undefined;
  found.rollups = page.map((r) => {
    const start = new Date(hourly ? iso(r["start"]) : `${String(r["start"])}T00:00:00.000Z`);
    return {
      start: start.toISOString(),
      end: new Date(start.getTime() + period).toISOString(),
      sampleCount: Number(r["sample_count"]),
      provenance: ((r["contributor_receipt_ids"] as string[] | null) ?? []).flatMap((id) => {
        const item = captured.get(id);
        return item === undefined ? [] : [item];
      }),
      lineageComplete:
        r["lineage_complete"] === true &&
        Array.isArray(r["contributor_receipt_ids"]) &&
        (r["contributor_receipt_ids"] as string[]).length > 0 &&
        (r["contributor_receipt_ids"] as string[]).every((id) => captured.has(id)),
      min: Number(r["min"]),
      max: Number(r["max"]),
      mean: Number(r["mean"]),
      ...(unit !== undefined ? { unit } : {}),
      ...(binWidth !== undefined && r["bins"] != null
        ? {
            histogram: {
              binWidth,
              bins: (r["bins"] as number[]).map(Number),
              counts: (r["counts"] as number[]).map(Number),
            },
          }
        : {}),
    };
  });
  const lastRollup = found.rollups.at(-1);
  if (rows.length > q.limit && lastRollup !== undefined)
    found.next = `${resolution}|${lastRollup.start}`;
  return found;
}

/** Keep database microseconds out of JS Date conversions when comparing raw page keys. */
function seriesCursor(cursor: string):
  | {
      resolution: SeriesResolution;
      start: string;
      issue?: string;
      days?: number;
    }
  | undefined {
  const [resolution, start, issue, days, ...rest] = cursor.split("|");
  const instant = (s: string | undefined, precision: number): s is string => {
    if (
      !s ||
      s.length !== 21 + precision ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/.test(s) ||
      s.startsWith("0000")
    )
      return false;
    const millis = `${s.slice(0, 23)}Z`;
    return Number.isFinite(Date.parse(millis)) && new Date(millis).toISOString() === millis;
  };
  if (resolution === "hourly" || resolution === "daily") {
    return instant(start, 3) && issue === undefined ? { resolution, start } : undefined;
  }
  if (
    resolution !== "raw" ||
    !instant(start, 6) ||
    !(issue === "-infinity" || instant(issue, 6)) ||
    !days ||
    !/^(0|[1-9]\d{0,4})$/.test(days) ||
    Number(days) > 32767 ||
    rest.length
  )
    return;
  return { resolution, start, issue, days: Number(days) };
}
