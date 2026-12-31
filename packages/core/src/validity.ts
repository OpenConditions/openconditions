import type { Registry } from "@openconditions/model";
import { CROWD_SOURCE_ID } from "./live-rows.js";
import type { QueryRunner } from "./query-runner.js";

type Rec = Record<string, unknown>;
type PropertyRetention = Pick<Registry, "property">;

/** A source's readings stay current for at least half an hour after its last successful poll. */
export const MIN_POLLED_VALIDITY_SEC = 1800;

/**
 * SQL for when the last successful poll of the `source_status` row aliased
 * `t` finished (its publication committed), else when it began: what read
 * validity, fusion freshness and freshness flips all date a source by.
 */
export function lastSuccessEnd(t: string): string {
  return `COALESCE((SELECT max(pa.finished_at) FROM conditions.source_poll_attempt pa
                     WHERE pa.source = ${t}.source AND pa.attempted_at = ${t}.last_success_at),
                   ${t}.last_success_at)`;
}

/**
 * Whether a reading is current for as long as its source keeps polling: a
 * bulk feed's reading of a change-only property. Such a reading is written
 * once per change and stores no `validUntil`; it is current until
 * `max(30 min, two cadences)` after its source's last successful poll,
 * computed when read ({@link withPolledValidity}).
 */
export function validWhilePolled(registry: PropertyRetention, record: Rec): boolean {
  const provenance = record["provenance"] as Rec | undefined;
  return (
    provenance?.["origin"] === "feed" &&
    provenance["accessMode"] === "bulk" &&
    registry.property(record["property"] as string)?.retention?.changeOnly === true
  );
}

/**
 * The sources whose polling a stored reading's validity follows: its own
 * source for a reading {@link validWhilePolled}, and for a fused reading of a change-only property every
 * contributing feed (a crowd contributor keeps its own lifetime). None for a
 * reading that states its own `validUntil`.
 */
function polledSources(registry: PropertyRetention, record: Rec): string[] {
  if (record["validUntil"] !== undefined) return [];
  const provenance = record["provenance"] as Rec | undefined;
  if (provenance !== undefined && validWhilePolled(registry, record)) {
    return [provenance["sourceId"] as string];
  }
  if (
    provenance?.["origin"] !== "derived" ||
    provenance["accessMode"] !== "bulk" ||
    registry.property(record["property"] as string)?.retention?.changeOnly !== true
  ) {
    return [];
  }
  const merged = (provenance["mergedSources"] as { source: string }[] | undefined) ?? [];
  return merged.map((m) => m.source).filter((source) => source !== CROWD_SOURCE_ID);
}

/**
 * The records with the `validUntil` their sources' polling gives them: a
 * reading {@link validWhilePolled} is current until its source's last
 * successful poll finished plus `max(30 min, two of its shortest data
 * cadences)`, a fused reading of a change-only property until the latest such
 * instant of its contributing feeds. A source that has not polled
 * successfully yet gives none. Every other record is returned as it is. At
 * most one statement, whatever the number of records. What peers sent states
 * its own validity (`conditions.peer_readings`).
 */
export async function withPolledValidity<T extends Rec>(
  db: QueryRunner,
  registry: PropertyRetention,
  records: readonly T[],
): Promise<T[]> {
  const sourcesOf = records.map((r) => polledSources(registry, r));
  const sources = [...new Set(sourcesOf.flat())];
  if (sources.length === 0) return [...records];
  // A poll is dated by when its successful attempt finished (its publication
  // committed), not when it began: a long poll would otherwise commit an
  // already lapsed success.
  const rows = await db.execute<{ source: string; valid_until: Date | string }[]>(
    `SELECT ss.source, ${lastSuccessEnd("ss")}
              + make_interval(secs => GREATEST(${MIN_POLLED_VALIDITY_SEC}, 2 * s.cadence_sec)) AS valid_until
       FROM conditions.source_status ss
       JOIN conditions.source s ON s.id = ss.source
      WHERE ss.source = ANY($1::text[]) AND ss.last_success_at IS NOT NULL`,
    [sources],
  );
  const until = new Map(rows.map((r) => [r.source, new Date(r.valid_until).getTime()]));
  return records.map((record, i) => {
    const instants = (sourcesOf[i] ?? []).flatMap((source) => until.get(source) ?? []);
    if (instants.length === 0) return record;
    const expiry = (record["freshness"] as Rec | undefined)?.["expiresAt"];
    const cap = typeof expiry === "string" ? Date.parse(expiry) : Number.POSITIVE_INFINITY;
    return { ...record, validUntil: new Date(Math.min(Math.max(...instants), cap)).toISOString() };
  });
}
