import { type SEVERITY_LABELS, UpstreamSource } from "@openconditions/model";
import { EVIDENCE, withEvidence } from "./db/records.js";
import { standingClauses } from "./live-rows.js";
import type { QueryRunner } from "./query-runner.js";
import { pageClosuresFirst, pageOverBoth, receivedRelation } from "./received.js";
import {
  binder,
  hasOnlySourceFilter,
  inBox,
  type RecordFilters,
  readExit,
  recordFilterClauses,
} from "./record-filters.js";
import { situationCompatibilityKey } from "./situation-compatibility.js";
import {
  FoldBudget,
  type Measure,
  measureOf,
  type Shape,
  sameMeasureAcrossSources,
} from "./situation-overlap.js";
import type { GrantedUse } from "./source-exits.js";
import { haversineMeters, vertexMean } from "./spatial.js";

type Rec = Record<string, unknown>;

/** A severity label the reader filters by, mildest first (`unknown` is never at least anything). */
export type SeverityLabel = (typeof SEVERITY_LABELS)[number];
const SEVERITY_ORDER: readonly SeverityLabel[] = ["none", "minor", "moderate", "major", "critical"];

export interface SituationQuery extends RecordFilters {
  /** Candidates for a message subscription. Recheck previously delivered records even after a move. */
  spatialCandidates?: {
    boxes: readonly NonNullable<RecordFilters["bbox"]>[];
    previousIds: readonly string[];
  };
  /** Every kind but these. */
  excludeKinds?: readonly string[];
  subtypes?: readonly string[];
  /** Only situations at least this severe. */
  minSeverity?: SeverityLabel;
  /** The instant situations are current at: not yet ended or expired. Default now. */
  at?: Date;
  /** Only situations starting within this many days after `at`. */
  horizonDays?: number;
  /**
   * A time window instead of an instant: situations whose validity overlaps
   * `[from, to]`, ended ones included. `to` defaults to `at`.
   */
  from?: Date;
  to?: Date;
  /** Each geometry simplified with this tolerance in degrees, written with 6 decimals. */
  simplify?: number;
  /** Only this instance's own: nothing a peer sent. */
  ownOnly?: boolean;
  /**
   * What the reader does with the situations. One a peer sent is listed while a
   * grant for that use holds it, and expires with that grant. Default `display`.
   */
  use?: GrantedUse;
  /** Every situation that closes a road before all others, each part by id. */
  closuresFirst?: boolean;
  /** The last id of the previous page. */
  cursor?: string;
  limit: number;
}

export interface SituationPage {
  records: Rec[];
  /** The cursor of the next page; null when this page is the last. */
  next: string | null;
}

// Count raw hits, including multiple effects of the same situation. The
// extra hit tells us when the two spatial indexes returned only a sample.
const BOX_HIT_LIMIT = 128;
// Probe local views only. A regional or world page can fill almost immediately
// in id order, so leave those queries alone even if some regions are sparse.
const MAX_PROBE_SPAN_DEG = 0.5;

/**
 * A situation belongs in the box if its own place or any effect's place
 * intersects it. A received one keeps both in one geometry (`reach`).
 */
function situationPageSql(
  bbox: SituationQuery["bbox"],
  p: (value: unknown) => string,
  filters: readonly string[],
  page: (clauses: readonly string[]) => string,
) {
  if (!bbox) return page(filters);
  const root = inBox("s.geom", bbox, p);
  const effect = inBox("e.geom", bbox, p);
  const intersects = `(${root} OR EXISTS (SELECT 1 FROM conditions.situation_effect e
         WHERE e.situation_id = s.id AND ${effect}))`;
  const [west, south, east, north] = bbox;
  if (east - west > MAX_PROBE_SPAN_DEG || north - south > MAX_PROBE_SPAN_DEG)
    return page([...filters, intersects]);

  // An OR across the two tables can walk every situation in id order for
  // a nearly empty box. Look up a complete small set by id instead. Array
  // membership counts each situation once, even when several places match.
  // Keep the limit in both branches so a busy box can still stop at a full
  // page. The mutually exclusive branches share one statement snapshot.
  const sparse = page([
    ...filters,
    `(SELECT count(*) FROM hits) <= ${BOX_HIT_LIMIT}`,
    "s.id = ANY(ARRAY(SELECT id FROM hits))",
  ]);
  const dense = page([...filters, `(SELECT count(*) FROM hits) > ${BOX_HIT_LIMIT}`, intersects]);
  return `WITH hits AS MATERIALIZED (
      SELECT s.id FROM conditions.situation s WHERE ${root}
      UNION ALL
      SELECT e.situation_id FROM conditions.situation_effect e WHERE ${effect}
      LIMIT ${BOX_HIT_LIMIT + 1}
    )
    (${sparse}) UNION ALL (${dense}) ORDER BY id`;
}

/**
 * The live situations matching `q`, one keyset page: this instance's own
 * ordered by id, then those received from peers, ordered by id. A
 * situation is current at `at` when it is not tombstoned, its own expiry has
 * not passed, its declared validity has not ended and it is neither ended nor
 * cancelled. With a window (`from`, `to`), a situation is listed when its
 * validity overlaps the window, ended or not: an earthquake of last week,
 * a burn scar mapped yesterday. A cancelled one never is, nor one past its
 * own expiry at `at`. A page reads both origins in separate statements. Use a single
 * snapshot for both. The origin may change between requests.
 */
export async function listSituations(db: QueryRunner, q: SituationQuery): Promise<SituationPage> {
  const part =
    (received: boolean, closures?: boolean) =>
    async (
      cursor: string | undefined,
      limit: number,
    ): Promise<{ rows: Rec[]; next: string | null }> =>
      received && q.ownOnly === true
        ? { rows: [], next: null }
        : situationPage(db, { ...q, cursor, limit, closures }, received);
  const page = q.closuresFirst
    ? await pageClosuresFirst(q.cursor, q.limit, (of) => part(of.received, of.closures))
    : await pageOverBoth(q.cursor, q.limit, part(false), part(true));
  return { records: page.rows, next: page.next };
}

type PagedQuery = Omit<SituationQuery, "cursor"> & {
  cursor: string | undefined;
  /** Only the situations that close a road, or only the others; absent, both. */
  closures: boolean | undefined;
};

const CLOSING = `(@.kind == "closure"
  || (@.kind == "lane_restriction" && @.vehicleImpact == "all_lanes_closed"))`;

/**
 * Whether the situation aliased `s` closes a road to anybody: by its kind, or by
 * an effect of its own or of a phase that leaves no lane open. A received one
 * has its effects in its record alone.
 */
const closesRoadSql = (received: boolean): string =>
  received
    ? `(s.kind = 'closure'
        OR jsonb_path_exists(s.record, '$.effects[*] ? ${CLOSING}')
        OR jsonb_path_exists(s.record, '$.details.phases[*].effects[*] ? ${CLOSING}'))`
    : `(s.kind = 'closure' OR EXISTS (
         SELECT 1 FROM conditions.situation_effect c WHERE c.situation_id = s.id
            AND (c.kind = 'closure' OR (c.kind = 'lane_restriction'
              AND c.value ->> 'vehicleImpact' = 'all_lanes_closed'))))`;

/** One page of this instance's situations, or of the received ones: the same filters over either. */
async function situationPage(
  db: QueryRunner,
  q: PagedQuery,
  received: boolean,
): Promise<{ rows: Rec[]; next: string | null }> {
  const at = (q.at ?? new Date()).toISOString();
  const params: unknown[] = [at];
  const p = binder(params);
  // The spatial predicate also admits effects outside the root geometry.
  const { bbox, ...filters } = q;
  const clauses = [
    // A received relation holds only what holds at the instant already.
    ...(received ? [] : standingClauses("situation", "s", "$1")),
    ...recordFilterClauses("s", filters, p),
  ];
  if (q.spatialCandidates) {
    // TraFF matches envelope overlap, including a shared edge. Use the spatial
    // indexes for disjoint areas without fetching everything between them.
    // The outer query still applies every visibility, time and cursor check.
    const { boxes, previousIds } = q.spatialCandidates;
    const envelopes = boxes.map(
      ([w, s, e, n]) => `ST_MakeEnvelope(${p(w)},${p(s)},${p(e)},${p(n)},4326)`,
    );
    const areas = `ARRAY[${envelopes.join(",")}]::geometry[]`;
    if (received) {
      clauses.push(`(s.reach && ANY(${areas}) OR s.id = ANY(${p([...previousIds])}::text[]))`);
    } else
      clauses.push(`s.id IN (
      SELECT r.id FROM conditions.situation r WHERE r.geom && ANY(${areas})
      UNION ALL
      SELECT e.situation_id FROM conditions.situation_effect e WHERE e.geom && ANY(${areas})
      UNION ALL
      SELECT unnest(${p([...previousIds])}::text[])
    )`);
  }
  if (q.from !== undefined) {
    clauses.push(
      "s.validity_status <> 'cancelled'",
      `(s.valid_to IS NULL OR s.valid_to >= ${p(q.from.toISOString())}::timestamptz)`,
      `(s.valid_from IS NULL OR s.valid_from <= ${p((q.to ?? new Date(at)).toISOString())}::timestamptz)`,
    );
  } else {
    clauses.push(
      "(s.valid_to IS NULL OR s.valid_to > $1::timestamptz)",
      "s.validity_status NOT IN ('ended', 'cancelled')",
    );
  }
  if (q.excludeKinds?.length) clauses.push(`s.kind <> ALL(${p([...q.excludeKinds])}::text[])`);
  if (q.subtypes?.length) clauses.push(`s.subtype = ANY(${p([...q.subtypes])}::text[])`);
  if (q.minSeverity && q.minSeverity !== "unknown") {
    const allowed = SEVERITY_ORDER.slice(SEVERITY_ORDER.indexOf(q.minSeverity));
    clauses.push(`s.severity = ANY(${p(allowed)}::text[])`);
  }
  if (q.horizonDays !== undefined) {
    clauses.push(
      `(s.valid_from IS NULL OR s.valid_from <= $1::timestamptz + make_interval(days => ${p(q.horizonDays)}))`,
    );
  }
  if (q.closures !== undefined)
    clauses.push(`${q.closures ? "" : "NOT "}${closesRoadSql(received)}`);
  if (q.cursor !== undefined) clauses.push(`s.id > ${p(q.cursor)}`);
  // A world of alert polygons is megabytes at full detail; a map drawing it
  // asks for fewer positions. The filters above read the stored geometry.
  const record =
    q.simplify === undefined
      ? "s.record"
      : `CASE WHEN s.geom IS NULL THEN s.record ELSE jsonb_set(s.record, '{location,geometry}',
           ST_AsGeoJSON(ST_SimplifyPreserveTopology(s.geom, ${p(q.simplify)}::float8), 6)::jsonb)
         END AS record`;
  const order =
    !received &&
    hasOnlySourceFilter(q) &&
    !q.excludeKinds?.length &&
    !q.subtypes?.length &&
    q.minSeverity === undefined &&
    q.horizonDays === undefined &&
    q.from === undefined &&
    q.to === undefined &&
    q.simplify === undefined
      ? "s.source_id, s.id"
      : "s.id";
  const limit = p(q.limit + 1);
  const pageOf = (from: string, columns: string, where: readonly string[]) =>
    `SELECT s.id, ${record}${columns}
       FROM ${from} s
      WHERE ${where.join(" AND ")}
      ORDER BY ${order}
      LIMIT ${limit}`;
  const rows = await db.execute<Rec[]>(
    received
      ? pageOf(receivedRelation.situation("$1", readExit(q.scope), q.use), "", [
          ...clauses,
          ...(bbox ? [inBox("s.reach", bbox, p)] : []),
        ])
      : situationPageSql(bbox, p, clauses, (where) =>
          pageOf("conditions.situation", EVIDENCE.situation, where),
        ),
    params,
  );
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    rows: page.map(withEvidence),
    next: rows.length > q.limit && last !== undefined ? String(last["id"]) : null,
  };
}

/** Spatial candidate thresholds; equivalence of traffic meaning is checked separately. */
const SAME_PLACE_M = 75;
/** The wider spatial gate requires a common road reference. */
const SAME_ROAD_M = 250;

/**
 * What folding one answer may cost in all, see {@link FoldBudget}: about a quarter of a
 * second. 20,000 reports of ordinary lines spread over several countries take half of it.
 */
const FOLD_STEPS = 40_000_000;
/** What a distance between two places, a piece of a line and a cell noted for a record cost in those. */
const DISTANCE_STEPS = 20;
const PIECE_STEPS = 20;
const CELL_STEPS = 50;
/** What noting one record of a cell as a candidate costs, and sorting it in. */
const NOTE_STEPS = 10;

/** A geometry's representative point: the mean of its vertices. */
function pointOf(geometry: unknown): [number, number] | undefined {
  const g = geometry as { coordinates?: unknown; geometries?: { coordinates?: unknown }[] } | null;
  return vertexMean(g?.coordinates, g?.geometries);
}

function roadRefs(record: Rec): Set<string> {
  const roads = ((record["location"] as Rec | undefined)?.["roads"] as Rec[] | undefined) ?? [];
  return new Set(
    roads
      .map((r) => r["ref"])
      .filter((ref): ref is string => typeof ref === "string")
      .map((ref) => ref.replace(/\s+/g, "").toUpperCase()),
  );
}

// Leave malformed arrays to the usual location readers, which can throw on them.
function coordinatesPresent(value: unknown): boolean {
  return Array.isArray(value) && (typeof value[0] === "number" || value.every(coordinatesPresent));
}

function canSkipLocation(location: Rec | undefined): boolean {
  const roads = location?.["roads"];
  if (roads !== undefined && (!Array.isArray(roads) || !roads.every(Boolean))) return false;
  const geometry = location?.["geometry"] as Rec | undefined;
  if (!geometry) return true;
  const parts = geometry["geometries"];
  if (geometry["type"] === "GeometryCollection") {
    return Array.isArray(parts) && parts.every((part) => coordinatesPresent(part?.coordinates));
  }
  return parts === undefined && coordinatesPresent(geometry["coordinates"]);
}

function canSkipEffects(effects: unknown): boolean {
  return !Array.isArray(effects) || effects.every((effect) => canSkipLocation(effect?.location));
}

function canSkipDedupe(records: readonly Rec[]): boolean {
  const source = (records[0]?.["provenance"] as Rec | undefined)?.["sourceId"];
  // Stored provenance and upstream snapshots share the same source identity schema.
  if (typeof source !== "string" || !UpstreamSource.shape.sourceId.safeParse(source).success)
    return false;
  for (const record of records) {
    const provenance = record?.["provenance"] as Rec | undefined;
    if (provenance?.["sourceId"] !== source || Array.isArray(provenance)) return false;
    if (
      !canSkipLocation(record["location"] as Rec | undefined) ||
      !canSkipEffects(record["effects"])
    )
      return false;
    const phases = (record["details"] as Rec | undefined)?.["phases"];
    if (Array.isArray(phases) && !phases.every((phase) => canSkipEffects(phase?.effects)))
      return false;
  }
  return true;
}

/**
 * Folds situations that describe one phenomenon from several sources: same
 * traffic meaning, precise compatible locations and different sources. Every
 * pair must be within 75 m, or within 250 m on a road both name. Unknown or
 * incomplete restrictions remain separate. The first in order survives and lists
 * the others in
 * `provenance.mergedSources`, so no source's attribution is dropped.
 *
 * Records whose meaning differs in what each publisher calls the measure fold
 * too when they are one measure by its dates and place
 * ({@link sameMeasureAcrossSources}); then the record covering the other
 * survives, and the one it replaces joins its `mergedSources`.
 *
 * It folds the records it is given, one keyset page: a fold across pages is
 * not offered, because whether a record survives depends on every earlier
 * record chained to it by distance, which can lie on any earlier page, and
 * reading those would turn each page into a scan of the walk so far.
 *
 * It costs at most {@link FOLD_STEPS}, whatever the records are. Once those are
 * spent the rest are returned as they are, and the answer is not `complete`.
 */
export function foldSituations(
  records: readonly Rec[],
  steps: number = FOLD_STEPS,
): { records: Rec[]; complete: boolean } {
  // Both ways of folding reports require different sources.
  if (canSkipDedupe(records)) return { records: records.slice(), complete: true };
  const budget = new FoldBudget(steps);

  type Member = { source: unknown; point: [number, number]; roads: Set<string> };
  type Group = {
    record: Rec;
    members: Member[];
    measure: Measure | undefined;
    order: number;
    replaced?: true;
  };
  const out: Group[] = [];
  const byMeaning = new Map<string, Group[]>();
  const byCell = new Map<number, Set<Group>>();
  const index = (group: Group, cells: Iterable<number>) => {
    for (const cell of cells) {
      const groups = byCell.get(cell);
      if (groups) groups.add(group);
      else byCell.set(cell, new Set([group]));
    }
  };
  for (const [at, record] of records.entries()) {
    if (budget.spent) {
      const rest = records.slice(at);
      return { records: [...out.map((group) => group.record), ...rest], complete: false };
    }
    const provenance = record["provenance"] as Rec;
    const point = pointOf((record["location"] as Rec | undefined)?.["geometry"]);
    const roads = roadRefs(record);
    const meaning = situationCompatibilityKey(record);
    const survivor =
      point === undefined || meaning === undefined
        ? undefined
        : byMeaning.get(meaning)?.find((o) => {
            budget.spend(1);
            // A survivor replaced across sources no longer carries this meaning.
            if (o.replaced || budget.spent) return false;
            return o.members.every((member) => {
              if (member.source === provenance["sourceId"]) return false;
              budget.spend(DISTANCE_STEPS);
              const distance = haversineMeters(member.point, point);
              return (
                distance <= SAME_PLACE_M ||
                (distance <= SAME_ROAD_M && [...roads].some((ref) => member.roads.has(ref)))
              );
            });
          });
    const measure = survivor === undefined ? measureOf(record) : undefined;
    const cells = measure === undefined ? [] : cellsOf(measure.shape, budget);
    if (measure) {
      const near = new Set<Group>();
      for (const cell of cells) {
        const groups = byCell.get(cell);
        if (groups === undefined || budget.spent) continue;
        budget.spend(groups.size * NOTE_STEPS);
        for (const group of groups) near.add(group);
      }
      let same: Group | undefined;
      let survives: Measure | undefined;
      for (const group of [...near].sort((x, y) => x.order - y.order)) {
        if (budget.spent) break;
        // Each source's own records stay apart, whichever of the group survives.
        if (group.members.some((member) => member.source === provenance["sourceId"])) continue;
        survives = group.measure && sameMeasureAcrossSources(group.measure, measure, budget);
        if (survives === undefined) continue;
        same = group;
        break;
      }
      if (same) {
        if (survives === measure) {
          same.record = merge(record, same.record);
          same.measure = measure;
          same.replaced = true;
          index(same, cells);
        } else {
          same.record = merge(same.record, record);
        }
        if (point) same.members.push({ source: provenance["sourceId"], point, roads });
        continue;
      }
    }
    if (survivor === undefined) {
      const group: Group = {
        record,
        members: point ? [{ source: provenance["sourceId"], point, roads }] : [],
        measure,
        order: out.length,
      };
      out.push(group);
      index(group, cells);
      if (meaning !== undefined && point !== undefined) {
        const groups = byMeaning.get(meaning) ?? [];
        groups.push(group);
        byMeaning.set(meaning, groups);
      }
      continue;
    }
    if (point) survivor.members.push({ source: provenance["sourceId"], point, roads });
    survivor.record = merge(survivor.record, record);
  }
  return { records: out.map((group) => group.record), complete: !budget.spent };
}

/**
 * `kept` listing `folded` among its merged sources, with any `folded` already
 * listed, so no source's attribution is dropped.
 */
function merge(kept: Rec, folded: Rec): Rec {
  const own = kept["provenance"] as Rec;
  const other = folded["provenance"] as Rec;
  return {
    ...kept,
    provenance: {
      ...own,
      mergedSources: [
        ...((own["mergedSources"] as Rec[] | undefined) ?? []),
        {
          source: other["sourceId"],
          recordId: other["recordId"],
          attribution: other["attribution"],
          ...(other["upstream"] !== undefined ? { upstream: other["upstream"] } : {}),
          link: "same_phenomenon",
        },
        ...((other["mergedSources"] as Rec[] | undefined) ?? []),
      ],
    },
  };
}

/** Grid cells, about a kilometre across. */
const CELL_DEG = 0.01;
/**
 * At most this many cells (about 50 km square) in the box of a record: one
 * spanning more is not compared as one measure with another.
 */
const MAX_CELLS = 2500;

/** The cells a shape's lines lie in or near: lines within a few metres of each other share one. */
function cellsOf({ bbox: [w, s, e, n], segments }: Shape, budget: FoldBudget): Set<number> {
  const grow = 30 / 111_320;
  const cell = (degrees: number) => Math.floor(degrees / CELL_DEG);
  const columns = cell(e + grow) - cell(w - grow) + 1;
  const rows = cell(n + grow) - cell(s - grow) + 1;
  const found = new Set<number>();
  if (columns * rows > MAX_CELLS) return found;
  // A piece of a segment shorter than a cell touches four of them at most.
  const piece = CELL_DEG / 2;
  for (let i = 0; i < segments.length; i += 4) {
    const [ax, ay, bx, by] = segments.subarray(i, i + 4) as unknown as Shape["bbox"];
    const pieces = Math.max(1, Math.ceil(Math.max(Math.abs(bx - ax), Math.abs(by - ay)) / piece));
    budget.spend(pieces * PIECE_STEPS);
    for (let k = 0; k < pieces; k++) {
      const [px, qx] = [ax + ((bx - ax) * k) / pieces, ax + ((bx - ax) * (k + 1)) / pieces];
      const [py, qy] = [ay + ((by - ay) * k) / pieces, ay + ((by - ay) * (k + 1)) / pieces];
      for (let x = cell(Math.min(px, qx) - grow); x <= cell(Math.max(px, qx) + grow); x++)
        for (let y = cell(Math.min(py, qy) - grow); y <= cell(Math.max(py, qy) + grow); y++)
          found.add((x + CELL_SHIFT) * 2 * CELL_SHIFT + (y + CELL_SHIFT));
    }
  }
  budget.spend(found.size * CELL_STEPS);
  return found;
}

/** Makes the column and row of every place on Earth a positive number. */
const CELL_SHIFT = 20_000;
