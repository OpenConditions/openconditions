/**
 * Reads what the SQL receiver shows at an instant, in the terms of the
 * comparison with the independent subscriber: through the functions every
 * reader goes through, with the stored body and version beside them. Test-only.
 */
import type { Instance, Rec } from "./pull-fixtures.integration.js";
import type { Seen, SeenEvent } from "./subscriber-view.js";

export async function seenBy({ sql }: Instance, at: string, use = "display"): Promise<Seen> {
  const records = await sql<(Omit<Seen["records"][number], "until"> & { until: Date })[]>`
    SELECT p.source_id AS source, p.class, p.id, r.version::float8 AS version, r.record AS raw,
           p.expires_at AS until, p.record AS shown
      FROM conditions.peer_records(${at}, ${use}) p
      JOIN conditions.peer_record r ON r.ref = p.ref AND r.class = p.class
    UNION ALL
    SELECT p.source_id, 'observation', p.record ->> 'id', d.version::float8,
           conditions.observation_record(s.template, d.reading), p.expires_at, p.record
      FROM conditions.peer_readings(${at}, ${use}) p
      JOIN conditions.peer_series s ON s.ref = p.ref
      JOIN conditions.peer_reading d ON d.series = s.ref`;
  const events = await sql<
    (Omit<SeenEvent, "journalledAt" | "receivedAt"> & { journalled_at: Date; received_at: Date })[]
  >`
    SELECT version::float8 AS version, ordinal, position::float8 AS position, class, record_id AS id,
           operation, revision, journalled_at, received_at, reason, record
      FROM conditions.peer_events(${at}, ${use}) ORDER BY version, ordinal`;
  const gaps = await sql<{ gap: Rec }[]>`
    SELECT jsonb_strip_nulls(jsonb_build_object('reason', reason, 'class', NULLIF(class, ''),
             'after', jsonb_build_object('version', after_version, 'ordinal', after_ordinal),
             'through', jsonb_build_object('version', through_version, 'ordinal', through_ordinal))) AS gap
      FROM conditions.peer_event_gaps(${at}, ${use})`;
  return {
    records: records.map(({ until, ...record }) => ({ ...record, until: until.toISOString() })),
    events: events.map(({ journalled_at, received_at, ...event }) => ({
      ...event,
      journalledAt: journalled_at.toISOString(),
      receivedAt: received_at.toISOString(),
    })),
    gaps: gaps.map(({ gap }) => gap),
  };
}
