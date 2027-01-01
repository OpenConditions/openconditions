import type { Registry } from "@openconditions/model";
import { CROWD_SOURCE_ID } from "./live-rows.js";
import type { QueryRunner } from "./query-runner.js";

type Rec = Record<string, unknown>;
type PropertyRetention = Pick<Registry, "property">;

/**
 * How long a polled state stands after the source's last accepted poll, which
 * had `cadenceSec` as its shortest data cadence: half an hour or two cadences,
 * whichever is longer. Every reader of a state takes it from here, and peers
 * are told the instant it comes to.
 */
export const polledStateSec = (cadenceSec: number): number => Math.max(1800, 2 * cadenceSec);

/**
 * Whether a reading is current for as long as its source keeps polling: a
 * bulk feed's reading of a change-only property. Such a reading is written
 * once per change and stores no `validUntil`; it is current until
 * {@link polledStateSec} after its source's last successful poll, computed
 * when read ({@link withPolledValidity}).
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
 * successful poll finished plus {@link polledStateSec}, both as that poll
 * was admitted: an interval edited since, a source
 * no longer catalogued or a failed poll changes nothing about it; a fused
 * reading of a change-only property until the latest such instant of its
 * contributing feeds. A source that has not polled successfully yet gives
 * none. Every other record is returned as it is. At most one statement,
 * whatever the number of records. What peers sent states its own validity
 * (`conditions.peer_readings`).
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
  const rows = await db.execute<
    { source: string; polled_at: Date | string; cadence_sec: number }[]
  >(
    `SELECT ss.source, ss.accepted_finished_at AS polled_at, ss.accepted_cadence_sec AS cadence_sec
       FROM conditions.source_status ss
      WHERE ss.source = ANY($1::text[]) AND ss.accepted_finished_at IS NOT NULL`,
    [sources],
  );
  const until = new Map(
    rows.map((r) => [
      r.source,
      new Date(r.polled_at).getTime() + polledStateSec(r.cadence_sec) * 1000,
    ]),
  );
  return records.map((record, i) => {
    const instants = (sourcesOf[i] ?? []).flatMap((source) => until.get(source) ?? []);
    if (instants.length === 0) return record;
    const expiry = (record["freshness"] as Rec | undefined)?.["expiresAt"];
    const cap = typeof expiry === "string" ? Date.parse(expiry) : Number.POSITIVE_INFINITY;
    return { ...record, validUntil: new Date(Math.min(Math.max(...instants), cap)).toISOString() };
  });
}
