/** Travel-time routes and their readings, written the way a poll of their feed writes them. */
import { observationId } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { writeSnapshot } from "@openconditions/storage";
import { storedPolicy } from "@openconditions/test-database";
import type postgres from "postgres";

type Rec = Record<string, unknown>;
const registry = productionRegistry();

export interface RouteReading {
  route: string;
  /** Coordinates, or just longitudes along a common latitude (52 by default). */
  line: number[] | [number, number][];
  lat?: number;
  lengthM: number;
  /** The journey time in seconds; null for a route without one. */
  seconds: number | null;
  /** The end of the measured minute. */
  at: string;
  revision?: string;
  /** What the reading says it is of, when that is not the route as given. */
  readingRevision?: string;
  readingLengthM?: number;
  start?: string;
  end?: string;
  measurement?: Rec;
}

const GOOD = {
  method: "reconstituted",
  availabilityPct: 100,
  coveragePct: 100,
  timelinessPct: 99.5,
};

export const routeId = (source: string, route: string) => `oc:feature:${source}:${route}`;

export async function seedTravelTimeSource(
  sql: postgres.Sql,
  id: string,
  { restricted = false } = {},
): Promise<void> {
  await sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, country,
      operator, license, attribution, cadence_sec, freshness_window_sec, effective_policy)
    VALUES (${id}, 'roads', 'datex2-travel-times', 'traveltimes', 'bulk', 'authoritative', 'NL', 'test',
      'CC0-1.0', 'Test', 300, 900, ${sql.json(storedPolicy({ redistribute: restricted ? "no" : "yes" }))})
    ON CONFLICT (id) DO UPDATE SET effective_policy = excluded.effective_policy`;
}

export async function writeRoutes(
  sql: postgres.Sql,
  source: string,
  readings: readonly RouteReading[],
  now: string,
): Promise<void> {
  const features: Rec[] = [];
  const observations: Rec[] = [];
  for (const r of readings) {
    const location = {
      geometry: {
        type: "LineString",
        coordinates: r.line.map((p) => (typeof p === "number" ? [p, r.lat ?? 52] : p)),
      },
      extent: "linear",
      geometryOrigin: "site_table",
      fuzziness: "exact",
      roads: [{ carriageway: "main" }],
    };
    const provenance = {
      origin: "feed",
      sourceId: source,
      sourceFormat: "datex2-travel-times",
      accessMode: "bulk",
      recordId: r.route,
      attribution: { provider: "Test", license: "CC0-1.0" },
      privacy: { class: "authoritative" },
      recordVersion: r.revision ?? "1",
    };
    const featureId = routeId(source, r.route);
    features.push({
      id: featureId,
      class: "feature",
      kind: "travel_time_route",
      temporality: "static",
      lifecycle: "operational",
      location,
      provenance,
      freshness: { fetchedAt: now },
      details: {
        kind: "travel_time_route",
        v: 1,
        length: { value: r.lengthM, unit: "m" },
        startCarriageway: r.start ?? "main",
        endCarriageway: r.end ?? "main",
      },
    });
    const draft: Rec = {
      class: "observation",
      kind: "observation",
      temporality: "live",
      location,
      provenance: { ...provenance, recordVersion: r.readingRevision ?? r.revision ?? "1" },
      freshness: { fetchedAt: now },
      subject: { kind: "feature", featureId },
      phenomenonTime: {
        start: new Date(Date.parse(r.at) - 60_000).toISOString(),
        end: r.at,
      },
      property: "traffic.travel_time",
      result:
        r.seconds === null
          ? { type: "unknown" }
          : { type: "quantity", value: r.seconds, unit: "s" },
      aggregation: "mean",
      ...(r.seconds === null
        ? {}
        : {
            measurement: {
              ...GOOD,
              routeLength: { value: r.readingLengthM ?? r.lengthM, unit: "m" },
              ...r.measurement,
            },
          }),
    };
    observations.push({
      id: observationId(source, draft as Parameters<typeof observationId>[1]),
      ...draft,
    });
  }
  const summary = await writeSnapshot(
    sql,
    source,
    { features, observations },
    {
      registry,
      instanceId: "test.local",
      now,
      complete: { feature: true },
      captureEvidence: "acquired",
    },
  );
  if (summary.rejected.length > 0)
    throw new Error(`routes rejected: ${JSON.stringify(summary.rejected[0])}`);
}
