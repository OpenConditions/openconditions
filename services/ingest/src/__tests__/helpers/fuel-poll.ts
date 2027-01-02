import type { CatalogFeed } from "@openconditions/ingest-framework";
import type { Registry } from "@openconditions/model";
import type postgres from "postgres";
import type { RunDeps } from "../../pipeline/run.js";
import { runSource } from "./authority.js";

/** One synthetic station. The parser's claimed attribution is deliberately untrusted. */
export function itemStation(buffer: Buffer, source: string, format: string, fetchedAt: string) {
  const s = JSON.parse(buffer.toString("utf8")) as { id: string; lon: number; lat: number };
  return {
    id: `oc:feature:${source}:${s.id}`,
    class: "feature",
    kind: "fuel_station",
    temporality: "static",
    lifecycle: "operational",
    name: [{ lang: "de", text: `Station ${s.id}` }],
    location: {
      geometry: { type: "Point", coordinates: [s.lon, s.lat] },
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
    },
    provenance: {
      origin: "feed",
      sourceId: source,
      sourceFormat: format,
      accessMode: "bulk",
      recordId: s.id,
      attribution: { provider: "payload claim", license: "payload claim" },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt },
    access: { audience: "public" },
    details: { kind: "fuel_station", v: 1, productsComplete: true },
  };
}

export function tickFor(
  feed: CatalogFeed,
  {
    registry,
    at,
    ...deps
  }: Pick<RunDeps, "sql" | "fetch" | "roles" | "room"> & {
    registry: Registry;
    at: (offsetMs: number) => string;
  },
) {
  return (offsetMs: number) =>
    runSource(feed, {
      ...deps,
      now: () => at(offsetMs),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      model: { registry, instanceId: "test.local" },
    });
}

export async function liveItemIds(sql: postgres.Sql, source: string) {
  const rows = await sql<{ id: string }[]>`
   SELECT id FROM conditions.feature
    WHERE source_id = ${source} AND tombstoned_at IS NULL ORDER BY id`;
  return rows.map(({ id }) => id.slice(id.lastIndexOf(":") + 1));
}

export async function lastAttempt(sql: postgres.Sql, source: string) {
  const [row] = await sql<{ id: number; outcome: string; error: string | null }[]>`
   SELECT id::int, outcome, error FROM conditions.source_poll_attempt
    WHERE source = ${source} ORDER BY id DESC LIMIT 1`;
  return row!;
}
