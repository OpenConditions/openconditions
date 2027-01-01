import { FUSED_SOURCE_IDS } from "@openconditions/model";
import { currentReadingClauses, standingClauses } from "./live-rows.js";
import type { QueryRunner } from "./query-runner.js";
import { receivedRelation } from "./received.js";
import { readExit, recordScopeClauses, type Scope, scopeClauses } from "./record-filters.js";

/** What one country, subdivision, class, kind (or property) and access mode holds now. */
export interface CoverageRow {
  country: string | null;
  subdivision: string | null;
  class: "situation" | "feature" | "offer" | "observation";
  /** The kind; `observation` for readings, which `property` tells apart. */
  kind: string;
  /** The property of the readings counted (observations only). */
  property?: string;
  accessMode: string;
  /** Live records, or for observations live series (one reading in effect each). */
  records: number;
  sources: string[];
  /** The latest successful poll among those sources. */
  lastSuccessAt: string | null;
  /** When the first of those sources may go stale, or its polls no longer carry these records. */
  freshUntil: string | null;
}

const iso = (v: unknown) =>
  v == null ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();

/**
 * Live record counts per country, subdivision, record class, kind and access
 * mode, and live series per property, with the sources behind them and how
 * fresh those sources are, as of `at` (default now), as `scope` may see
 * them: no record of a source withheld from it is counted and no such source
 * named. What counts is what the lists of each class would give. A reading has no country of its own: it counts
 * under its source's catalogue country (none for crowd readings, nor for one
 * a peer sent). What peers sent counts beside this instance's own and says
 * nothing of when its source was polled. Fused rows, `@fused` and
 * `@fused-public`, restate other rows and are not counted.
 */
export async function readCoverage(
  db: QueryRunner,
  opts: { scope: Scope; at?: Date },
): Promise<CoverageRow[]> {
  const live = (cls: "situation" | "feature" | "offer") =>
    [...standingClauses(cls, "r", "$1"), ...recordScopeClauses("r", opts.scope)].join(" AND ");
  const received = recordScopeClauses("r", opts.scope).join(" AND ");
  const currentReadings = [
    "l.source_id <> ALL($2::text[])",
    ...currentReadingClauses("l", "$1", opts.scope),
  ].join(" AND ");
  const rows = await db.execute<Record<string, unknown>[]>(
    `SELECT c.country, c.subdivision, c.class, c.kind, c.property, c.access_mode,
            count(*)::int AS records,
            array_agg(DISTINCT c.source_id ORDER BY c.source_id) AS sources,
            max(ss.last_success_at) AS last_success_at,
            min(CASE WHEN ss.freshness_deadline IS NULL OR c.access_mode <> 'bulk'
                  THEN ss.freshness_deadline
                  ELSE LEAST(ss.freshness_deadline,
                    CASE c.class WHEN 'observation' THEN e.readings_until
                                 WHEN 'offer' THEN e.offers_until ELSE e.records_until END)
                END) AS fresh_until
       FROM (SELECT r.country, r.subdivision, 'situation' AS class, r.kind,
                    NULL::text AS property, r.access_mode, r.source_id,
                    r.source_id AS polled
               FROM conditions.situation r WHERE ${live("situation")}
             UNION ALL
             SELECT r.country, r.subdivision, 'feature', r.kind, NULL, r.access_mode, r.source_id, r.source_id
               FROM conditions.feature r WHERE ${live("feature")}
             UNION ALL
             SELECT r.country, r.subdivision, 'offer', r.kind, NULL, r.access_mode, r.source_id, r.source_id
               FROM conditions.offer r WHERE ${live("offer")}
             UNION ALL
             SELECT s.country, s.subdivision, 'observation', 'observation', l.property,
                    l.access_mode, l.source_id, l.source_id
               FROM conditions.observation_latest l
               LEFT JOIN conditions.source s ON s.id = l.source_id
              WHERE ${currentReadings}
             UNION ALL
             SELECT r.record #>> '{location,admin,country}',
                    r.record #>> '{location,admin,subdivision}', r.class, r.kind, NULL, 'bulk',
                    r.source_id, NULL
               FROM ${receivedRelation.any("$1", readExit(opts.scope))} r WHERE ${received}
             UNION ALL
             SELECT NULL, NULL, 'observation', 'observation', l.property, 'bulk', l.source_id, NULL
               FROM ${receivedRelation.observation("$1", readExit(opts.scope))} l
              WHERE ${scopeClauses("l", opts.scope).join(" AND ")}) c
       LEFT JOIN conditions.source_status ss ON ss.source = c.polled
       LEFT JOIN conditions.source_evidence e ON e.source = c.polled
      GROUP BY c.country, c.subdivision, c.class, c.kind, c.property, c.access_mode
      ORDER BY c.country NULLS LAST, c.subdivision NULLS FIRST, c.class, c.kind,
               c.property NULLS FIRST, c.access_mode`,
    [(opts.at ?? new Date()).toISOString(), [...FUSED_SOURCE_IDS]],
  );
  return rows.map((r) => ({
    country: (r["country"] as string | null) ?? null,
    subdivision: (r["subdivision"] as string | null) ?? null,
    class: r["class"] as CoverageRow["class"],
    kind: r["kind"] as string,
    ...(r["property"] != null ? { property: r["property"] as string } : {}),
    accessMode: r["access_mode"] as string,
    records: r["records"] as number,
    sources: r["sources"] as string[],
    lastSuccessAt: iso(r["last_success_at"]),
    freshUntil: iso(r["fresh_until"]),
  }));
}
