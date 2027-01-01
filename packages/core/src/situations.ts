import { type SEVERITY_LABELS, UpstreamSource } from "@openconditions/model";
import { EVIDENCE, withEvidence } from "./db/records.js";
import type { QueryRunner } from "./query-runner.js";
import { ownOriginClause, pageOverBoth, receivedRelation } from "./received.js";
import {
  binder,
  hasOnlySourceFilter,
  inBox,
  type RecordFilters,
  readUse,
  recordFilterClauses,
} from "./record-filters.js";
import { situationCompatibilityKey } from "./situation-compatibility.js";
import { type Shape, sameMeasureAcrossSources, shapeOf } from "./situation-overlap.js";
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
 * own expiry at `at`. Each page is one statement, so a walk never returns a
 * record twice and never skips one that exists throughout it; a record
 * changed mid-walk may appear in either state.
 */
export async function listSituations(db: QueryRunner, q: SituationQuery): Promise<SituationPage> {
  const page = await pageOverBoth(
    q.cursor,
    q.limit,
    (cursor, limit) => situationPage(db, { ...q, cursor, limit }, false),
    async (cursor, limit) =>
      q.ownOnly === true
        ? { rows: [], next: null }
        : situationPage(db, { ...q, cursor, limit }, true),
  );
  return { records: page.rows, next: page.next };
}

type PagedQuery = Omit<SituationQuery, "cursor"> & { cursor: string | undefined };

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
    ...(received
      ? []
      : [
          "s.tombstoned_at IS NULL",
          "(s.expires_at IS NULL OR s.expires_at > $1::timestamptz)",
          ownOriginClause("s"),
        ]),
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
      ? pageOf(receivedRelation.situation("$1", readUse(q.scope)), "", [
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
 */
export function dedupeSituations(records: readonly Rec[]): Rec[] {
  // Both ways of folding reports require different sources.
  if (canSkipDedupe(records)) return records.slice();

  type Member = { source: unknown; point: [number, number]; roads: Set<string> };
  type Group = {
    record: Rec;
    members: Member[];
    shape: Shape | undefined;
    order: number;
    replaced?: true;
  };
  const out: Group[] = [];
  const byMeaning = new Map<string, Group[]>();
  const byCell = new Map<string, Group[]>();
  const index = (group: Group) => {
    if (!group.shape) return;
    for (const cell of cellsOf(group.shape)) {
      const groups = byCell.get(cell);
      if (!groups) byCell.set(cell, [group]);
      else if (!groups.includes(group)) groups.push(group);
    }
  };
  for (const record of records) {
    const provenance = record["provenance"] as Rec;
    const point = pointOf((record["location"] as Rec | undefined)?.["geometry"]);
    const roads = roadRefs(record);
    const meaning = situationCompatibilityKey(record);
    const survivor =
      point === undefined || meaning === undefined
        ? undefined
        : byMeaning.get(meaning)?.find((o) => {
            // A survivor replaced across sources no longer carries this meaning.
            if (o.replaced) return false;
            return o.members.every((member) => {
              if (member.source === provenance["sourceId"]) return false;
              const distance = haversineMeters(member.point, point);
              return (
                distance <= SAME_PLACE_M ||
                (distance <= SAME_ROAD_M && [...roads].some((ref) => member.roads.has(ref)))
              );
            });
          });
    const shape = shapeOf(record);
    if (survivor === undefined && shape) {
      const near = [...new Set(cellsOf(shape).flatMap((cell) => byCell.get(cell) ?? []))].sort(
        (x, y) => x.order - y.order,
      );
      // Each source's own records stay apart, whichever of the group survives.
      const same = near.find(
        (g) =>
          g.shape &&
          g.members.every((member) => member.source !== provenance["sourceId"]) &&
          sameMeasureAcrossSources(g.record, g.shape, record, shape),
      );
      if (same?.shape) {
        if (sameMeasureAcrossSources(same.record, same.shape, record, shape) === record) {
          same.record = merge(record, same.record);
          same.shape = shape;
          same.replaced = true;
          index(same);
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
        shape,
        order: out.length,
      };
      out.push(group);
      index(group);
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
  return out.map((o) => o.record);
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

/** Grid cells, about a kilometre across, near a shape's bounding box. */
const CELL_DEG = 0.01;
/**
 * At most this many cells (about 50 km square) per record: a record spanning
 * more is not compared as one measure with another, rather than indexed in a
 * number of cells its publisher chooses.
 */
const MAX_CELLS = 2500;
function cellsOf(shape: Shape): string[] {
  const grow = 30 / 111_320;
  const [w, s, e, n] = shape.bbox;
  const columns = Math.floor((e + grow) / CELL_DEG) - Math.floor((w - grow) / CELL_DEG) + 1;
  const rows = Math.floor((n + grow) / CELL_DEG) - Math.floor((s - grow) / CELL_DEG) + 1;
  if (columns * rows > MAX_CELLS) return [];
  const out: string[] = [];
  for (let x = Math.floor((w - grow) / CELL_DEG); x <= Math.floor((e + grow) / CELL_DEG); x++)
    for (let y = Math.floor((s - grow) / CELL_DEG); y <= Math.floor((n + grow) / CELL_DEG); y++)
      out.push(`${x}:${y}`);
  return out;
}
