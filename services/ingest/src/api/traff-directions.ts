import { haversineMeters, orderedLine } from "@openconditions/core";
import {
  BIND_DEFAULTS,
  isDirectionalDigitrafficSpeed,
  type LngLat,
  polylineLengthM,
  RESOLVER_VERSION,
  refScore,
} from "@openconditions/roads";
import type postgres from "postgres";

type Rec = Record<string, unknown>;

/** Compare the two walks at every vertex, in order. Interpolating by distance
 * keeps this linear in the number of vertices even on long motorway works. */
function follows(a: LngLat[], b: LngLat[], scale: number): boolean {
  let distance = 0;
  let start = 0;
  let j = 1;
  for (const [i, vertex] of a.entries()) {
    const previous = a[i - 1];
    if (previous) distance += haversineMeters(previous, vertex) * scale;
    while (j < b.length) {
      const p = b[j - 1];
      const q = b[j];
      if (!p || !q) return false;
      const length = haversineMeters(p, q);
      if (!(length > 0)) return false;
      if (distance > start + length && j < b.length - 1) {
        start += length;
        j++;
        continue;
      }
      const t = Math.min(1, (distance - start) / length);
      const point: LngLat = [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])];
      if (haversineMeters(vertex, point) > BIND_DEFAULTS.maxOffsetM) return false;
      break;
    }
  }
  return true;
}

type Span = {
  record_id: string;
  record_revision: number;
  seq: number;
  ref: string | null;
  coords: LngLat[] | null;
};

function matchesPath(record: Rec, spans: Span[]): boolean {
  const location = record["location"] as Rec;
  const roads = location["roads"] as Rec[] | undefined;
  const ref = roads?.[0]?.["ref"];
  if (
    roads?.length !== 1 ||
    typeof ref !== "string" ||
    !spans.every((s, i) => s.seq === i && refScore([ref], s.ref) === 1)
  )
    return false;
  const line = orderedLine(location["geometry"]);
  const path = orderedLine({ type: "MultiLineString", coordinates: spans.map((s) => s.coords) });
  const first = line?.[0],
    last = line?.at(-1);
  // The graph's endpoint tolerance must leave distinct start and end zones.
  if (
    !line ||
    !path ||
    !first ||
    !last ||
    haversineMeters(first, last) <= 2 * BIND_DEFAULTS.maxOffsetM
  )
    return false;
  const a = polylineLengthM(line),
    b = polylineLengthM(path);
  return (
    a > 0 &&
    b > 0 &&
    Math.abs(a - b) <= BIND_DEFAULTS.maxOffsetM + a * 0.01 &&
    follows(line, path, b / a) &&
    follows(path, line, a / b)
  );
}

/** Read the existing directed spans in the same snapshot as the public records.
 * An exact binding alone can have a rival or bridge disconnected stretches. */
export async function matchedTraffDirections(
  tx: postgres.TransactionSql,
  records: Rec[],
): Promise<Map<string, number>> {
  const candidates = records.filter(isDirectionalDigitrafficSpeed);
  const matches = new Map<string, number>();
  if (!candidates.length) return matches;
  const spans = await tx<Span[]>`
    SELECT b.record_id, b.record_revision, r.seq, rs.ref,
           CASE WHEN r.start_fraction >= 0 AND r.start_fraction < r.end_fraction
                  AND r.end_fraction <= 1 AND right(rs.highway, 5) <> '_link'
                THEN ST_AsGeoJSON(ST_LineSubstring(rs.geom::geography,
                       r.start_fraction, r.end_fraction)::geometry)::jsonb -> 'coordinates'
           END AS coords
      FROM conditions.record_binding b
      JOIN conditions.situation s ON s.id = b.record_id AND s.revision = b.record_revision
      JOIN conditions.road_graph_state g ON g.singleton AND g.status = 'ready'
        AND g.generation = b.graph_generation
      JOIN conditions.record_segment r USING (record_class, record_id, effect_id)
      LEFT JOIN conditions.road_segment rs ON rs.segment_id = r.segment_id
        AND rs.way_id = r.way_id AND rs.dir = r.dir
     WHERE b.record_class = 'situation' AND b.effect_id = ''
       AND b.record_id = ANY(${candidates.map((r) => String(r["id"]))}::text[])
       AND b.resolver_version = ${RESOLVER_VERSION} AND b.status = 'exact'
       AND b.direction_mode = 'single' AND b.alternative_confidence IS NULL
       AND b.confidence BETWEEN 0.9 AND 1 AND b.reason IS NULL
     ORDER BY b.record_id, r.seq`;
  const paths = new Map<string, Span[]>();
  for (const span of spans) {
    const path = paths.get(span.record_id);
    if (path) path.push(span);
    else paths.set(span.record_id, [span]);
  }
  for (const record of candidates) {
    const id = String(record["id"]);
    const path = paths.get(id);
    const revision = path?.[0]?.record_revision;
    if (
      path &&
      revision !== undefined &&
      revision === record["revision"] &&
      matchesPath(record, path)
    )
      matches.set(id, revision);
  }
  return matches;
}
