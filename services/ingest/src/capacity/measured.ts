import type postgres from "postgres";

import type { RoleTransfer, Transfers } from "../authority/spent.js";
import type { History } from "./history.js";
import { databaseLoad } from "./telemetry.js";
import { type Qualification, qualifications } from "./trials.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** The least, the mean and the most of what was looked at. */
export interface Spread {
  low: number;
  mean: number;
  high: number;
}

/** Stored series of one property of a source, those about its features apart from those about their components. */
export interface SeriesCount {
  property: string;
  component: boolean;
  series: number;
}

/** With how many of them keep a history, as they were last written. */
export type StoredSeries = SeriesCount & { kept: number };

export interface PollCosts {
  polls: number;
  cadenceSec?: number;
  role?: string;
  /** The most a poll took, and what one takes on average. */
  cpuMs?: number;
  cpuMsMean?: number;
  peakMemoryBytes?: number;
  commonBytes?: Spread;
  commonRequests?: Spread;
  byRole?: ReturnType<typeof observedRoles>;
  /** Per poll. */
  requests?: Spread;
  receivedBytes?: Spread;
  /** Per publication, what others wrote meanwhile included. */
  walBytes?: Spread;
  durationMs?: Spread;
}

/** What this instance's own work and storage say of one source. */
export interface FeedMeasured extends PollCosts {
  qualification?: Qualification;
  series: readonly SeriesCount[];
  /** Live features, situations and offers. */
  records: number;
  /** Of them, the situations derived from its readings. */
  derived: number;
  /** Share of live records and latest readings entirely inside the area. Unknown if any lacks a location. */
  insideArea?: number;
}

/**
 * What a row of each kind takes with its indexes, as the database's own statistics have
 * it: a summary without the room that deleted ones left in their table.
 */
export interface RowBytes {
  latest?: number;
  sample?: number;
  hour?: number;
  record?: number;
}

export interface InstanceMeasured {
  peerBytesToday?: number;
  other?: Awaited<ReturnType<typeof otherWork>>;
  feeds: ReadonlyMap<string, FeedMeasured>;
  rows: RowBytes;
  /** What the tables of the history take, whoever it is of. */
  history: History;
  databaseBytes: number;
  reservedBytes?: number;
  rollupLagSec?: number;
}

/** The polls of a source that are looked at: its last ones, and none from longer ago than a week. */
const POLLS_PER_SOURCE = 300;
const WINDOW_DAYS = 7;

/** Outcomes of ticks and work that asked and wrote nothing. */
const NO_POLL = ["running", "superseded", "skipped_overlap", "missing_configuration", "held"];

/**
 * The most a poll of the source took lately, by the window the preview goes by; 0 where none tells.
 * One that was given up for what it took counts for a day, as its publisher may have sent so much once.
 */
export async function largestPoll(sql: Sql, id: string) {
  const [row] = await sql<{ bytes: string | null; wal: string | null }[]>`
    SELECT max(received_bytes) AS bytes, max(wal_bytes) AS wal FROM (
    SELECT received_bytes, wal_bytes FROM conditions.source_poll_attempt
      WHERE source=${id} AND purpose='poll'
        AND (outcome<>ALL(${NO_POLL}) OR ((requests>0 OR wal_bytes>0) AND attempted_at>now()-interval '1 day'))
        AND attempted_at>now()-make_interval(days=>${WINDOW_DAYS})
      ORDER BY attempted_at DESC LIMIT ${POLLS_PER_SOURCE}) p`;
  return { bytes: Number(row?.bytes ?? 0), wal: Number(row?.wal ?? 0) };
}

type SpreadRow = [low: number | null, mean: number | null, high: number | null];

const spreadOf = ([low, mean, high]: SpreadRow): Spread | undefined =>
  low === null || mean === null || high === null
    ? undefined
    : { low: Number(low), mean: Number(mean), high: Number(high) };

/**
 * Reads what the attempts already say of each source, and counts what is
 * stored of it. It writes nothing, asks nobody, and looks at a bounded number of
 * polls however long the instance has run.
 */
export async function readMeasured(
  sql: Sql,
  ids: readonly string[],
  area?: readonly [number, number, number, number],
): Promise<InstanceMeasured> {
  const list = [...new Set(ids)];
  const trials = await qualifications(sql, list);
  const [delivery] = await sql<{ bytes: string }[]>`
    SELECT bytes FROM conditions.federation_egress
     WHERE day >= date_trunc('day', statement_timestamp(), 'UTC')`;
  const attempts = await readPollCosts(sql, list);
  const { series, rows, history } = await measuredSeries(sql, list);
  const box = area
    ? sql`ST_MakeEnvelope(${area[0]}, ${area[1]}, ${area[2]}, ${area[3]}, 4326)`
    : sql`NULL::geometry`;
  const records = await sql<
    {
      id: string;
      records: number;
      derived: number;
      population: number;
      placed: number;
      inside: number;
    }[]
  >`
    SELECT r.source_id AS id, count(*) FILTER (WHERE NOT r.reading)::int AS records,
           count(*)::int AS population, count(r.geom)::int AS placed,
           count(*) FILTER (WHERE r.derived)::int AS derived,
           count(*) FILTER (WHERE ST_CoveredBy(r.geom, ${box}))::int AS inside
      FROM (SELECT source_id, geom, false AS derived, false AS reading FROM conditions.feature
             WHERE source_id = ANY(${list}::text[]) AND tombstoned_at IS NULL
            UNION ALL
            SELECT source_id, geom, origin = 'derived', false FROM conditions.situation
             WHERE source_id = ANY(${list}::text[]) AND tombstoned_at IS NULL
            UNION ALL
            SELECT source_id, geom, false, false FROM conditions.offer
             WHERE source_id = ANY(${list}::text[]) AND tombstoned_at IS NULL
            UNION ALL
            SELECT source_id, geom, false, true FROM conditions.observation_latest
             WHERE ${area !== undefined} AND source_id = ANY(${list}::text[])) r
     GROUP BY 1`;
  const stored = new Map(records.map((row) => [row.id, row]));
  const feeds = [...attempts].map(([id, costs]): [string, FeedMeasured] => {
    const held = stored.get(id);
    const qualification = trials.get(id);
    return [
      id,
      {
        ...costs,
        ...(qualification ? { qualification } : {}),
        series: series.filter((s) => s.id === id).map(({ id: _, kept: __, ...count }) => count),
        records: held?.records ?? 0,
        derived: held?.derived ?? 0,
        ...(area && held && held.placed > 0 && held.placed === held.population
          ? { insideArea: held.inside / held.placed }
          : {}),
      },
    ];
  });
  return {
    feeds: new Map(feeds),
    peerBytesToday: Number(delivery?.bytes ?? 0),
    rows,
    history,
    other: await otherWork(sql),
    ...(await databaseLoad(sql)),
  };
}

/** The committed series population plus rows staged in this publication, without scanning records. */
export async function measuredSeries(sql: Sql, list: string[]) {
  const series = await sql<(StoredSeries & { id: string })[]>`
    SELECT source_id AS id, property, component_key IS NOT NULL AS component, count(*)::int AS series,
           count(retention_days)::int AS kept
      FROM conditions.observation_latest WHERE source_id = ANY(${list}::text[])
     GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
  // A table never analyzed has no row count yet, and so no size of a row. The table of the
  // summaries keeps the room of deleted ones, so a row is no more than what it needs itself:
  // its columns as they were analyzed, 28 bytes of header and pointer, and a quarter for indexes.
  const [sizes] = await sql<
    (Record<keyof RowBytes, number | null> & Record<"samples" | "hours", string>)[]
  >`
    WITH RECURSIVE parts AS (
      SELECT 'conditions.observation'::regclass AS oid
      UNION ALL SELECT i.inhrelid FROM pg_inherits i JOIN parts p ON i.inhparent = p.oid
    ), samples AS (
      SELECT sum(pg_total_relation_size(c.oid)) AS held,
             sum(pg_total_relation_size(c.oid)) FILTER (WHERE c.reltuples > 0) AS bytes,
             sum(c.reltuples) FILTER (WHERE c.reltuples > 0) AS n
        FROM parts JOIN pg_class c USING (oid) WHERE c.relkind = 'r'
    ), sized AS (
      SELECT c.relname, pg_total_relation_size(c.oid) / c.reltuples AS bytes
        FROM pg_class c
       WHERE c.relnamespace = 'conditions'::regnamespace AND c.reltuples > 0
         AND c.relname IN ('observation_latest', 'observation_rollup_hourly', 'feature')
    )
    SELECT (SELECT bytes FROM sized WHERE relname = 'observation_latest') AS latest,
           (SELECT (bytes / n)::float8 FROM samples) AS sample,
           (SELECT LEAST(bytes, (SELECT 1.25 * (28 + sum(avg_width * (1 - null_frac))) FROM pg_stats
              WHERE schemaname = 'conditions' AND tablename = relname))
              FROM sized WHERE relname = 'observation_rollup_hourly') AS hour,
           (SELECT bytes FROM sized WHERE relname = 'feature') AS record,
           (SELECT held FROM samples) AS samples,
           pg_total_relation_size('conditions.observation_rollup_hourly') AS hours`;
  const rows = Object.fromEntries(
    (["latest", "sample", "hour", "record"] as const).flatMap((kind) =>
      sizes?.[kind] == null ? [] : [[kind, Number(sizes[kind])]],
    ),
  );
  const history = { sample: Number(sizes?.samples ?? 0), hour: Number(sizes?.hours ?? 0) };
  return { series, rows, history };
}

/** Average each endpoint over the polls that actually asked it, including 304s. */
export function observedRoles(readings: Transfers["byRole"][], polls: number) {
  const groups = new Map<string, [RoleTransfer, ...RoleTransfer[]]>();
  for (const reading of readings) {
    for (const [role, part] of Object.entries(reading)) {
      const group = groups.get(role);
      // Newest first. A replacement URL or account starts its own range.
      if (!group) groups.set(role, [part]);
      else if (group[0].key === part.key) group.push(part);
    }
  }
  return Object.fromEntries(
    [...groups].map(([role, parts]) => {
      const spread = (values: number[]): Spread => ({
        low: values.length === polls ? Math.min(...values) : 0,
        mean: values.reduce((total, value) => total + value, 0) / values.length,
        high: Math.max(...values),
      });
      return [
        role,
        {
          key: parts[0].key,
          cadenceSec: parts[0].cadenceSec,
          bytes: spread(parts.map((p) => p.bytes)),
          requests: spread(parts.map((p) => p.requests)),
        },
      ] as const;
    }),
  );
}

/** A single bounded history for previews and trials. */
export async function readPollCosts(sql: Sql, list: string[]) {
  const spread = (column: string) =>
    sql.unsafe(`json_build_array(min(a.${column}), avg(a.${column}), max(a.${column}))`);
  const attempts = await sql<
    (Record<
      "requests" | "received" | "common_bytes" | "common_requests" | "wal" | "duration",
      SpreadRow
    > & {
      id: string;
      polls: number;
      role: string | null;
      cadence: number | null;
      cpu: number | null;
      cpu_mean: number | null;
      memory: string | null;
      by_role: Transfers["byRole"][] | null;
    })[]
  >`
    SELECT q.id, count(a.id)::int AS polls, ${spread("requests")} AS requests,
           ${spread("received_bytes")} AS received, ${spread("wal_bytes")} AS wal,
           ${spread("duration_ms")} AS duration, ${spread("common_bytes")} AS common_bytes,
           ${spread("common_requests")} AS common_requests,
           (array_agg(a.role ORDER BY a.attempted_at DESC))[1] AS role,
           (array_agg(a.cadence_sec ORDER BY a.attempted_at DESC))[1] AS cadence,
           max((a.poll_work->>'cpuMs')::float8) AS cpu,
           avg((a.poll_work->>'cpuMs')::float8) AS cpu_mean,
           max((a.poll_work->>'peakMemoryBytes')::bigint) AS memory,
           json_agg(a.poll_work->'byRole' ORDER BY a.attempted_at DESC, a.id DESC)
             FILTER (WHERE a.poll_work ? 'byRole') AS by_role
      FROM unnest(${list}::text[]) AS q(id)
      LEFT JOIN LATERAL (
        SELECT id, attempted_at, role, cadence_sec, received_bytes, requests, duration_ms, wal_bytes, poll_work,
               COALESCE((poll_work->>'commonBytes')::bigint, received_bytes) AS common_bytes,
               COALESCE((poll_work->>'commonRequests')::int, requests) AS common_requests
          FROM conditions.source_poll_attempt p
         WHERE p.source = q.id AND p.purpose = 'poll'
           AND (p.outcome <> ALL(${NO_POLL}) OR p.requests > 0 OR p.wal_bytes > 0)
           AND p.attempted_at > now() - make_interval(days => ${WINDOW_DAYS})
         ORDER BY p.attempted_at DESC LIMIT ${POLLS_PER_SOURCE}) a ON true
     GROUP BY q.id`;
  return new Map(
    attempts.map((row): [string, PollCosts] => {
      const part = (name: string, value: SpreadRow) => {
        const known = spreadOf(value);
        return known === undefined ? {} : { [name]: known };
      };
      return [
        row.id,
        {
          polls: row.polls,
          ...part("requests", row.requests),
          ...part("receivedBytes", row.received),
          ...part("walBytes", row.wal),
          ...part("durationMs", row.duration),
          ...(row.role ? { role: row.role } : {}),
          ...(row.cadence ? { cadenceSec: row.cadence } : {}),
          ...(row.cpu === null ? {} : { cpuMs: row.cpu }),
          ...(row.cpu_mean === null ? {} : { cpuMsMean: row.cpu_mean }),
          ...(row.memory === null ? {} : { peakMemoryBytes: Number(row.memory) }),
          ...(row.by_role
            ? {
                ...part("commonBytes", row.common_bytes),
                ...part("commonRequests", row.common_requests),
                byRole: observedRoles(row.by_role, row.polls),
              }
            : {}),
        },
      ];
    }),
  );
}

/** What is no poll has no interval to be counted by. It counts as it was in the last day. */
export async function otherWork(sql: Sql) {
  const [row] = await sql<{ received: string | null; wal: string | null }[]>`
    SELECT sum(received_bytes) AS received, sum(wal_bytes) AS wal
      FROM conditions.source_poll_attempt
     WHERE attempted_at > now() - interval '1 day' AND purpose <> 'poll'`;
  return { download: Number(row?.received ?? 0), wal: Number(row?.wal ?? 0) };
}
