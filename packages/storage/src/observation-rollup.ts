import type { Registry } from "@openconditions/model";
import type postgres from "postgres";
import { deriving } from "./derivations.js";
import { oldestHistory, overduePartitions } from "./observation-partitions.js";
import {
  historyIsStill,
  holdProgress,
  type RollupPeriod,
  rollupFrontiers,
  storeProgress,
} from "./rollup-progress.js";

export type { RollupPeriod } from "./rollup-progress.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** A reading may arrive this late and still count in its hour's (or day's) rollup. */
export const ROLLUP_LATENESS_HOURS = 6;
/** Hours aggregated per statement, bounding a catch-up's memory and lock time. */
const BATCH_HOURS = 24;

export interface RollupResult {
  /** The period the run aggregated up to (exclusive), or undefined when there was nothing to do. */
  through?: string;
  /** Rollup rows written. */
  rows: number;
  /** A poll that began before the closing was announced still writes: run it again soon. */
  waiting?: true;
}

/** The properties a period rolls up, and the histogram bin width of those that keep one. */
function rolledUp(registry: Registry, period: RollupPeriod) {
  return registry.properties().flatMap((p) => {
    const rollup = p.retention?.rollup;
    if (rollup?.period !== period) return [];
    return [
      {
        property: p.code,
        bin_width: "histogram" in rollup ? rollup.histogram.binWidth : null,
      },
    ];
  });
}

const floorTo = (t: number, step: number) => Math.floor(t / step) * step;

/**
 * The bin width of the `traffic.speed` histogram: bin b covers [2b, 2b+2)
 * km/h, so a percentile read off a merged histogram lands within 2 km/h of
 * the exact value (~1.7% at motorway free flow). Stored rollups hold bin
 * indexes, so it changes only with the property's registry entry.
 */
export const SPEED_BIN_WIDTH_KPH = 2;

/**
 * Reads the `frac` percentile off a merged speed histogram, as an expression
 * over the `bin`/`cum_c`/`total` columns a caller's cumulative CTE exposes:
 * the first bin whose cumulative count reaches `frac` of the total, at its
 * midpoint (the least biased speed for a value known only to lie in the bin).
 * Percentiles over many hours do not decompose; histograms do, which is why
 * the rollup keeps them.
 */
export function histogramPercentileKph(sql: postgres.Sql, frac: number) {
  return sql`(min(bin) FILTER (WHERE cum_c >= ${frac} * total))::double precision
             * ${SPEED_BIN_WIDTH_KPH} + ${SPEED_BIN_WIDTH_KPH / 2}`;
}

/**
 * The statement that rolls the readings of [`$2`, `$3`) up into the period's
 * rollup table, for the properties of `$1` ({@link rollupParameters}). It
 * aggregates twice and joins nothing to an aggregate: per series, period and
 * bin first, with the bin's contributor receipts, then per series and period.
 * The API exposes the mean. Sum live readings in key order within each bin
 * and bins in order within the period, so changing the scan order cannot
 * change the last bits of the result.
 *
 * A period is only summarised a second time after a wrong clock had it closed. If its
 * readings were dropped meanwhile, the few that came since do not take the place of the
 * summary of them all: that gives way to one of as many readings or more, a
 * correction's among them. What is removed for good goes with its summaries, so
 * nothing stands in the way of a smaller one then.
 *
 * Joined, an estimate of one row, which a day partition's last hours get when
 * they were written after its last analysis, made a nested loop of two
 * aggregates of every series.
 */
export function rollupStatement(period: RollupPeriod): string {
  const table = period === "hourly" ? "observation_rollup_hourly" : "observation_rollup_daily";
  const bucket =
    period === "hourly"
      ? "date_trunc('hour', o.phenomenon_start, 'UTC')"
      : "(o.phenomenon_start AT TIME ZONE 'UTC')::date";
  const column = period === "hourly" ? "hour_utc" : "day_utc";
  const histogram = period === "hourly";
  return `WITH bins AS (
     SELECT o.series_id, ${bucket} AS bucket,
       CASE WHEN w.bin_width IS NULL THEN NULL
            ELSE LEAST(32767, GREATEST(0, floor(x.v / w.bin_width)))::smallint END AS bin,
       count(*) AS c, min(x.v) AS mn, max(x.v) AS mx, sum(x.v ORDER BY o.phenomenon_start, o.retention_days) AS s,
       COALESCE(array_agg(DISTINCT x.receipt_id) FILTER (WHERE x.receipt_id IS NOT NULL),
         '{}') AS receipt_ids,
       ${
         histogram
           ? `min(d.location_hash) AS first_location, max(d.location_hash) AS last_location,
       bool_and(d.location_hash IS NOT NULL) AS located,`
           : ""
       }
       bool_and(x.receipt_id IS NOT NULL) AS complete
     FROM conditions.observation o
     JOIN conditions.observation_latest l ON l.series_id = o.series_id
     ${histogram ? "LEFT JOIN conditions.observation_descriptor d ON d.id=o.descriptor_id AND d.series_id=o.series_id" : ""}
     JOIN jsonb_to_recordset($1::text::jsonb) AS w(property text, bin_width double precision)
       ON w.property = l.property
     CROSS JOIN LATERAL (
       SELECT COALESCE(o.value_num, o.value_money::double precision) AS v,
              o.extra #>> '{provenance,creditReceiptId}' AS receipt_id) x
     WHERE o.phenomenon_start >= $2 AND o.phenomenon_start < $3 AND x.v IS NOT NULL
       AND o.issued_at = '-infinity'
     GROUP BY o.series_id, bucket, bin
   )
   INSERT INTO conditions.${table} (series_id, ${column}, sample_count,
     ${histogram ? "location_hash, bins, counts, " : ""}min, max, mean, contributor_receipt_ids, lineage_complete)
   SELECT b.series_id, b.bucket, sum(b.c)::int,
     ${
       histogram
         ? `CASE WHEN bool_and(b.located) AND min(b.first_location) = max(b.last_location)
               THEN min(b.first_location) END,
          array_agg(b.bin ORDER BY b.bin) FILTER (WHERE b.bin IS NOT NULL),
          array_agg(b.c ORDER BY b.bin) FILTER (WHERE b.bin IS NOT NULL),`
         : ""
     }
     min(b.mn), max(b.mx), sum(b.s ORDER BY b.bin) / sum(b.c),
     (SELECT array_agg(DISTINCT id ORDER BY id) FROM jsonb_array_elements_text(
        jsonb_path_query_array(jsonb_agg(b.receipt_ids), '$[*][*]')) id),
     bool_and(b.complete)
   FROM bins b
   GROUP BY b.series_id, b.bucket
   ON CONFLICT (series_id, ${column}) DO UPDATE SET
     sample_count = excluded.sample_count,
     ${histogram ? "location_hash = excluded.location_hash, bins = excluded.bins, counts = excluded.counts," : ""}
     min = excluded.min, max = excluded.max, mean = excluded.mean,
     contributor_receipt_ids = excluded.contributor_receipt_ids,
     lineage_complete = excluded.lineage_complete
   WHERE excluded.sample_count >= ${table}.sample_count`;
}

/** The parameters of {@link rollupStatement}: the properties rolled up and the time range. */
export function rollupParameters(
  properties: { property: string; bin_width: number | null }[],
  from: Date,
  to: Date,
): string[] {
  return [JSON.stringify(properties), from.toISOString(), to.toISOString()];
}

/**
 * Aggregates finished periods of history into rollups: count, minimum,
 * maximum and mean of each series per hour or day, and for a property that
 * declares one a histogram (sparse bins of the declared width, bin-ascending,
 * clamped at zero) — percentiles over many hours do not decompose, histograms
 * do. A period is finished once it ended `ROLLUP_LATENESS_HOURS` ago; the
 * run walks from where the last one stopped (`observation_rollup_progress`),
 * or from the oldest reading still held, and records how far it got. Money
 * readings roll up by amount. Forecasts (the rows with an issue time) say
 * what was expected, not what was measured, and are left out. Each batch is a
 * derivation ({@link deriving}): history removed meanwhile is not summarised.
 *
 * It waits for no poll and no poll for it (`rollup-progress.ts`): where one that
 * began earlier still writes, it says so (`waiting`) and what it announced stands
 * for the next run. A clock that ran ahead closes what has not been measured yet;
 * the next run by a right one takes that back and closes it again from what was
 * kept, so readings are refused no longer than until then.
 */
export async function rollupObservations(
  sql: postgres.Sql,
  opts: { registry: Registry; period: RollupPeriod; now: Date },
): Promise<RollupResult> {
  const { period } = opts;
  const properties = rolledUp(opts.registry, period);
  const step = period === "hourly" ? HOUR_MS : DAY_MS;
  const cutoff = floorTo(opts.now.getTime() - ROLLUP_LATENESS_HOURS * HOUR_MS, step);
  if (properties.length === 0) return { rows: 0 };
  let rows = 0;
  let through: number | undefined;
  const result = (waiting?: true): RollupResult => ({
    rows,
    ...(through === undefined ? {} : { through: new Date(through).toISOString() }),
    ...(waiting ? { waiting } : {}),
  });
  for (;;) {
    const closing = await sql.begin(async (tx) => {
      const held = await holdProgress(tx, period);
      const progress = {
        ...held,
        finalized: held.finalized && Math.min(held.finalized, cutoff),
        closing: held.closing && Math.min(held.closing, cutoff),
      };
      if (progress.closing === undefined) {
        // Polls that begin from here on keep to this, before anything is read.
        progress.closing = cutoff;
        progress.epoch++;
      }
      if (progress.finalized === progress.closing) {
        await storeProgress(tx, period, { ...progress, closing: undefined, epoch: held.epoch });
        return undefined;
      }
      await storeProgress(tx, period, progress);
      return progress.closing;
    });
    if (closing === undefined) return result();
    for (let done = false; !done; ) {
      const batch = await deriving(sql, async (tx) => {
        const progress = await holdProgress(tx, period);
        // Another run finished it meanwhile, or took it back.
        if (progress.closing !== closing) return { count: 0, to: closing };
        if (!(await historyIsStill(tx, period, progress.epoch))) return undefined;
        const [first] =
          progress.finalized === undefined
            ? await tx<{ oldest: Date | null }[]>`
                SELECT min(phenomenon_start) AS oldest FROM conditions.observation`
            : [];
        const start = progress.finalized ?? first?.oldest?.getTime() ?? closing;
        const from = Math.min(floorTo(start, step), closing);
        const to = Math.min(from + BATCH_HOURS * HOUR_MS, closing);
        const count =
          from < to
            ? (
                await tx.unsafe(
                  rollupStatement(period),
                  rollupParameters(properties, new Date(from), new Date(to)),
                )
              ).count
            : 0;
        await storeProgress(tx, period, {
          finalized: to,
          closing: to === closing ? undefined : closing,
          epoch: progress.epoch,
        });
        return { count, to };
      });
      if (batch === undefined) return result(true);
      rows += batch.count;
      through = batch.to;
      done = batch.to === closing;
    }
  }
}

/** What keeps the readings' history in shape. */
export const HISTORY_WORK = ["hourly_summaries", "daily_summaries", "expired_readings"] as const;

/** Such work that did not get done when it was due. */
export interface OverdueHistoryWork {
  work: (typeof HISTORY_WORK)[number];
  /** When it was due first. */
  since: string;
}

/**
 * The work on the readings' history that was missed more than once: a closing that
 * is two periods behind, or a day of readings kept two hours past its end. Worked out
 * from what is stored, so it stands whichever process was to do it.
 */
export async function overdueHistoryWork(
  sql: postgres.Sql,
  opts: { registry: Registry; now: Date },
): Promise<OverdueHistoryWork[]> {
  const now = opts.now.getTime();
  const overdue: OverdueHistoryWork[] = [];
  const frontiers = await rollupFrontiers(sql);
  for (const [period, step, work] of [
    ["hourly", HOUR_MS, "hourly_summaries"],
    ["daily", DAY_MS, "daily_summaries"],
  ] as const) {
    const properties = rolledUp(opts.registry, period).map(({ property }) => property);
    if (properties.length === 0) continue;
    const days = properties.map((code) => opts.registry.property(code)?.retention?.rawDays ?? 0);
    const reached = frontiers.get(period) ?? (await oldestHistory(sql, new Set(days)));
    if (reached === undefined) continue;
    const due = floorTo(reached, step) + step + ROLLUP_LATENESS_HOURS * HOUR_MS;
    if (now - due >= 2 * step) overdue.push({ work, since: new Date(due).toISOString() });
  }
  const [expired] = (await overduePartitions(sql, opts)).sort((a, b) => a.since - b.since);
  if (expired) {
    overdue.push({ work: "expired_readings", since: new Date(expired.since).toISOString() });
  }
  return overdue;
}

/** How long rollups are kept: hourly 35 days (the longest window a derivation reads), daily 400. */
export function rollupRetentionDaysFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const read = (key: string, fallback: number) => {
    const raw = env[key];
    const days = raw == null || raw === "" ? Number.NaN : Number(raw);
    return Number.isInteger(days) && days > 0 ? days : fallback;
  };
  return {
    hourly: read("OPENCONDITIONS_ROLLUP_HOURLY_DAYS", 35),
    daily: read("OPENCONDITIONS_ROLLUP_DAILY_DAYS", 400),
  };
}

/**
 * Series whose rollups are deleted per statement when their property no
 * longer rolls up: an hourly series holds at most a row an hour of its
 * retention (840 at 35 days), so a statement deletes a bounded number.
 */
const RETIRED_SERIES_BATCH = 50;

/**
 * Deletes rollups older than their retention, and the rollups of series
 * whose property no longer rolls up at that period: no reader asks for
 * them, and they would otherwise stay their whole retention. The retired
 * series are found by walking the distinct series of the rollup table along
 * its primary key, one index probe a series, not by reading every rollup
 * row: once they are gone, the daily run finds none at the cost of a few
 * thousand probes.
 */
export async function pruneRollups(
  sql: postgres.Sql,
  opts: { now: Date; hourlyDays: number; dailyDays: number; registry: Registry },
): Promise<{ hourly: number; daily: number; retired: number }> {
  const hourly = await sql.begin(
    (tx) => tx`
    DELETE FROM conditions.observation_rollup_hourly
     WHERE hour_utc < ${new Date(opts.now.getTime() - opts.hourlyDays * DAY_MS)}`,
  );
  const daily = await sql.begin(
    (tx) => tx`
    DELETE FROM conditions.observation_rollup_daily
     WHERE day_utc < ${new Date(opts.now.getTime() - opts.dailyDays * DAY_MS)}::date`,
  );
  let retired = 0;
  for (const [period, table] of [
    ["hourly", "observation_rollup_hourly"],
    ["daily", "observation_rollup_daily"],
  ] as const) {
    const kept = rolledUp(opts.registry, period).map((p) => p.property);
    const series = await sql.unsafe<{ series_id: string }[]>(
      `WITH RECURSIVE s AS (
         (SELECT r.series_id FROM conditions.${table} r ORDER BY r.series_id LIMIT 1)
         UNION ALL
         SELECT (SELECT r.series_id FROM conditions.${table} r
                  WHERE r.series_id > s.series_id ORDER BY r.series_id LIMIT 1)
           FROM s WHERE s.series_id IS NOT NULL
       )
       SELECT s.series_id::text AS series_id FROM s
         JOIN conditions.observation_latest l ON l.series_id = s.series_id
        WHERE l.property <> ALL($1::text[])`,
      [kept],
    );
    const ids = series.map((r) => r.series_id);
    for (let i = 0; i < ids.length; i += RETIRED_SERIES_BATCH) {
      const result = await sql.begin((tx) =>
        tx.unsafe(`DELETE FROM conditions.${table} WHERE series_id = ANY($1::bigint[])`, [
          ids.slice(i, i + RETIRED_SERIES_BATCH),
        ]),
      );
      retired += result.count;
    }
  }
  return { hourly: hourly.count, daily: daily.count, retired };
}
