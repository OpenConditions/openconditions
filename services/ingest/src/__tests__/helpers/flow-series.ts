/**
 * Readings of measurement sites for the speed-pipeline suites, written the way a
 * flow poll writes them, and the rollup rows the nightly derivations read.
 */
import { captureLicensing } from "@openconditions/ingest-framework";
import { type Attribution, observationId } from "@openconditions/model";
import {
  ensureObservationPartitions,
  retentionClasses,
  writeSnapshot,
} from "@openconditions/storage";
import { storedPolicy } from "@openconditions/test-database";
import type postgres from "postgres";
import { historyRegistry } from "./history-registry.js";

type Rec = Record<string, unknown>;
type Geometry =
  | { type: "Point"; coordinates: number[] }
  | { type: "LineString"; coordinates: number[][] }
  | { type: "MultiLineString"; coordinates: number[][][] };

// Flow series keep their former histories: the series reads are tested on them.
const registry = historyRegistry();

/** The subject key of a site's series, as the baselines and snaps key it. */
export const siteKey = (source: string, site: string) => `feature:oc:feature:${source}:${site}`;

/** Registers a flow source of `domain` (roads unless given) in the catalogue table, as boot does. */
export async function seedFlowSource(
  sql: postgres.Sql,
  id: string,
  domain = "roads",
): Promise<void> {
  await sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, country,
      operator, license, attribution, cadence_sec, freshness_window_sec, effective_policy)
    VALUES (${id}, ${domain}, 'datex2-measured', 'flow', 'bulk', 'authoritative', 'NL', 'test',
      'CC0-1.0', 'Test', 60, 300, ${sql.json(storedPolicy())})
    ON CONFLICT (id) DO NOTHING`;
}

export interface SiteReading {
  site: string;
  geometry: Geometry;
  direction?: import("@openconditions/model").DirectionRef;
  roads?: { ref?: string; carriageway?: string }[];
  /** The reading's instant, or its period's start when `until` is given. */
  at: string;
  /** The end of a reading over a period (a 15-minute mean, say). */
  until?: string;
  speed?: number;
  /** A level of service the source states. */
  los?: string;
  /** The free-flow speed the reading's baseline carries. */
  freeFlowKph?: number;
  baselineSource?: "native" | "derived" | "osm_maxspeed";
  attribution?: Attribution;
  upstream?: import("@openconditions/model").MergedSource["upstream"];
  /** A lane or class channel of the site. */
  componentKey?: string;
}

export function draft(source: string, r: SiteReading, property: string, result: Rec): Rec {
  const d: Rec = {
    class: "observation",
    kind: "observation",
    temporality: "live",
    property,
    subject: {
      kind: "feature",
      featureId: `oc:feature:${source}:${r.site}`,
      ...(r.componentKey !== undefined ? { componentKey: r.componentKey } : {}),
    },
    result,
    phenomenonTime: r.until !== undefined ? { start: r.at, end: r.until } : { instant: r.at },
    aggregation: property === "traffic.speed" ? "mean" : "instantaneous",
    location: {
      geometry: r.geometry,
      ...(r.direction && { direction: r.direction }),
      ...(r.roads && { roads: r.roads }),
      extent: r.geometry.type === "Point" ? "point" : "linear",
      geometryOrigin: "site_table",
      fuzziness: "exact",
    },
    provenance: {
      origin: "feed",
      sourceId: source,
      sourceFormat: "datex2-measured",
      accessMode: "bulk",
      recordId: r.site,
      attribution: r.attribution ?? { provider: "Test", license: "CC0-1.0" },
      ...(r.upstream ? { upstream: r.upstream } : {}),
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: r.at },
    ...(property === "traffic.speed" && r.freeFlowKph !== undefined
      ? {
          baseline: {
            freeFlow: { value: r.freeFlowKph, unit: "km/h" },
            source: r.baselineSource ?? "native",
          },
        }
      : {}),
  };
  d["id"] = observationId(source, d as Parameters<typeof observationId>[1]);
  return d;
}

/** Simulates the acquisition stamp explicitly; the production credit projection has no catalogue access. */
export async function captureFlowAttribution(
  sql: postgres.Sql,
  source: string,
): Promise<Attribution> {
  const rows = await sql`WITH RECURSIVE ancestry AS (
    SELECT s.*,ARRAY[s.id] AS path FROM conditions.source s WHERE s.id=${source}
    UNION ALL SELECT p.*,a.path || p.id FROM ancestry a JOIN conditions.source p ON p.id=a.parent_source_id WHERE NOT p.id=ANY(a.path)
  ) SELECT * FROM ancestry ORDER BY cardinality(path) DESC`;
  const parent = rows[0];
  const own = rows.at(-1);
  if (!parent || !own) return { provider: source, license: "CC0-1.0" };
  const name = parent.credit_name ?? parent.operator ?? source;
  const licensing = captureLicensing({ id: parent.id, name, license: own.license });
  for (const row of rows)
    if (row.credit_notice)
      licensing.bindings.push({ ...licensing.bindings[0]!, notice: row.credit_notice });
  return {
    provider: parent.attribution,
    name,
    license: own.license,
    licensing,
    ...(parent.credit_url ? { url: parent.credit_url } : {}),
    ...(parent.id !== source ? { parentSourceId: parent.id, childSourceId: source } : {}),
    publisher: { name: parent.operator },
  };
}

/**
 * Writes one poll's site readings of `source` (speed and stated level of
 * service) as of `now`, with the history partitions that time needs. The
 * source is registered as a flow feed of `domain` (roads unless given) unless
 * `catalogued` is false.
 */
export async function writeSiteReadings(
  sql: postgres.Sql,
  source: string,
  readings: readonly SiteReading[],
  now: string,
  { catalogued = true, domain }: { catalogued?: boolean; domain?: string } = {},
): Promise<void> {
  if (catalogued) await seedFlowSource(sql, source, domain);
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(now),
  });
  const observations = readings.flatMap((r) => [
    ...(r.speed !== undefined
      ? [draft(source, r, "traffic.speed", { type: "quantity", value: r.speed, unit: "km/h" })]
      : []),
    ...(r.los !== undefined
      ? [draft(source, r, "traffic.los", { type: "category", value: r.los, vocabulary: "los" })]
      : []),
  ]);
  const summary = await writeSnapshot(
    sql,
    source,
    { observations },
    {
      registry,
      instanceId: "test.local",
      now,
      complete: { situation: true },
    },
  );
  if (summary.rejected.length > 0) {
    throw new Error(`readings rejected: ${JSON.stringify(summary.rejected[0])}`);
  }
}

/** Writes a site's `measurement_site` feature, naming the roads its location is on. */
export async function writeSiteFeature(
  sql: postgres.Sql,
  source: string,
  site: string,
  geometry: Geometry,
  roads: readonly { ref: string }[],
  now: string,
): Promise<void> {
  const feature: Rec = {
    id: `oc:feature:${source}:${site}`,
    class: "feature",
    kind: "measurement_site",
    type: "traffic",
    temporality: "static",
    lifecycle: "operational",
    location: {
      geometry,
      extent: geometry.type === "Point" ? "point" : "linear",
      geometryOrigin: "site_table",
      fuzziness: "exact",
      roads,
    },
    provenance: {
      origin: "feed",
      sourceId: source,
      sourceFormat: "datex2-measured",
      accessMode: "bulk",
      recordId: site,
      attribution: { provider: "Test", license: "CC0-1.0" },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: now },
    details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
  };
  const summary = await writeSnapshot(
    sql,
    source,
    { features: [feature] },
    { registry, instanceId: "test.local", now, complete: false },
  );
  if (summary.rejected.length > 0) {
    throw new Error(`feature rejected: ${JSON.stringify(summary.rejected[0])}`);
  }
}

/** The series id of a site's `traffic.speed` series. */
export async function speedSeriesId(sql: postgres.Sql, subjectKey: string): Promise<number> {
  const [row] = await sql<{ series_id: string }[]>`
    SELECT series_id FROM conditions.observation_latest
     WHERE subject_key = ${subjectKey} AND property = 'traffic.speed'`;
  if (row === undefined) throw new Error(`no speed series for ${subjectKey}`);
  return Number(row.series_id);
}

/** One hour of a speed series' rollup: a sparse histogram of 2 km/h bins. */
export async function seedHourly(
  sql: postgres.Sql,
  seriesId: number,
  hour: string | Date,
  bins: readonly number[],
  counts: readonly number[],
): Promise<void> {
  // Simulated samples are explicitly attributed to the acquisition held when this
  // test fixture writes them; this is not production/history reconstruction.
  const [acquired] =
    await sql`SELECT contributor_receipt_id,md5((template->'location')::text) AS location_hash FROM conditions.observation_latest WHERE series_id=${seriesId}`;
  const receiptIds = acquired?.contributor_receipt_id ? [acquired.contributor_receipt_id] : null;
  const total = counts.reduce((a, b) => a + b, 0);
  const mean = bins.reduce((a, b, i) => a + (b * 2 + 1) * counts[i]!, 0) / Math.max(1, total);
  await sql`
    INSERT INTO conditions.observation_rollup_hourly
      (series_id, hour_utc, sample_count, bins, counts, min, max, mean, contributor_receipt_ids, lineage_complete,location_hash)
    VALUES (${seriesId}, ${hour instanceof Date ? hour.toISOString() : hour}, ${total},
      ${bins as number[]}::smallint[], ${counts as number[]}::int[],
      ${Math.min(...bins) * 2}, ${Math.max(...bins) * 2 + 2}, ${mean}, ${receiptIds}::text[], ${receiptIds !== null},${acquired?.location_hash ?? null})
    ON CONFLICT (series_id, hour_utc) DO UPDATE SET
      location_hash=excluded.location_hash,sample_count = excluded.sample_count, bins = excluded.bins, counts = excluded.counts,
      contributor_receipt_ids=excluded.contributor_receipt_ids,lineage_complete=excluded.lineage_complete`;
}

/**
 * A site with a speed series, and one hour of its rollup holding `speeds`
 * (binned as the hourly rollup bins them). Returns the site's subject key.
 */
export async function seedSpeedHour(
  sql: postgres.Sql,
  source: string,
  site: string,
  speeds: readonly number[],
  hour: Date,
  geometry: Geometry = { type: "Point", coordinates: [0, 0] },
): Promise<string> {
  const key = siteKey(source, site);
  const [held] = await sql`SELECT 1 FROM conditions.observation_latest
    WHERE subject_key = ${key} AND property = 'traffic.speed'`;
  if (held === undefined) {
    const now = new Date().toISOString();
    await writeSiteReadings(sql, source, [{ site, geometry, at: now, speed: speeds[0] ?? 0 }], now);
  }
  const histogram = new Map<number, number>();
  for (const v of speeds) {
    const bin = Math.max(0, Math.floor(v / 2));
    histogram.set(bin, (histogram.get(bin) ?? 0) + 1);
  }
  const bins = [...histogram.keys()].sort((a, b) => a - b);
  await seedHourly(
    sql,
    await speedSeriesId(sql, key),
    hour,
    bins,
    bins.map((b) => histogram.get(b)!),
  );
  return key;
}

/** Bind a seeded site with the same location identity the matcher records. */
export async function bindSite(
  sql: postgres.Sql,
  subject: string,
  segment: string,
  at: string,
  from: number,
  to: number,
) {
  await sql`INSERT INTO conditions.sensor_segment
    (subject_key,segment_id,location_hash,offset_m,matched_at,from_fraction,to_fraction)
    VALUES (${subject},${segment},(SELECT md5((template->'location')::text)
      FROM conditions.observation_latest WHERE subject_key=${subject} AND component_key IS NULL LIMIT 1),
      0,${at},${from},${to})
    ON CONFLICT (subject_key,segment_id) DO NOTHING`;
}

/** A completed spine build for the suite's configured regions. */
export async function seedProfileGraph(sql: postgres.Sql, generation = "test-graph") {
  await sql`INSERT INTO conditions.road_graph_state
    (generation, status, regions, highway_classes, pbf_provenance, imported_at, activated_at)
    VALUES (${generation},'ready',${process.env["SEGMENT_REGIONS"] ?? "[]"}::text::jsonb,'["motorway"]','[]',now(),now())
    ON CONFLICT (singleton) DO UPDATE SET generation=excluded.generation, status='ready',
      regions=excluded.regions, profile_generation=NULL`;
}
