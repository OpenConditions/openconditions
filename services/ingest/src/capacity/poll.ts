import { coreLog } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { rollupRetentionDaysFromEnv } from "@openconditions/storage";
import type postgres from "postgres";
import { readingDigest, requestDigest, scheduleKey } from "../acquisition/execution.js";
import type { AttemptTerminal, WorkPermit } from "../authority/permit.js";
import { type Spent, spentBy, transfersOf } from "../authority/spent.js";
import { factsOf } from "../domains.js";
import { isLarge, LARGE_BYTES, laneLayout } from "../importers/lanes.js";
import type { Weight } from "../importers/work-turn.js";
import { confirmingRoles } from "../pipeline/roles.js";
import { dataRoles } from "../pipeline/run-types.js";
import { type DayUse, limitsDays, peaksBeside, readDayUse, waitsForDay } from "./day.js";
import { NoRoom, type StorageGuard } from "./guard.js";
import { workOf } from "./held-polls.js";
import { type HistoryKept, historyBytes, historyRows, historyToCome } from "./history.js";
import { type Capacity, reserveOf } from "./limits.js";
import {
  largestPoll,
  measuredSeries,
  otherWork,
  readPollCosts,
  type SeriesCount,
  type StoredSeries,
} from "./measured.js";
import { dayOver, type OverLimit, trialOver } from "./over-limit.js";
import { batchExcess } from "./publication.js";
import { recurringCosts, trialTransfers } from "./recurring.js";
import type { Allocation, Hold, HoldReason } from "./reservations.js";
import {
  largeSource,
  limitFor,
  MAX_FRONTIER_AGE_SEC,
  MIB,
  maintenanceOf,
  type TrialSample,
  trialLimits,
  workingSet,
} from "./sizing.js";
import { counters, databaseLoad } from "./telemetry.js";
import { clearOverLimit, isMeasured, noteLarge, qualifications, Trial } from "./trials.js";

type Tx = postgres.TransactionSql;

/** The poll waits for another reason than room: its next tick looks again, and nothing has to be freed. */
export class PollWaits extends Error implements Hold {
  constructor(
    readonly reason: HoldReason,
    message: string,
  ) {
    super(message);
  }
}

const held = (reason: HoldReason, why: string) => new NoRoom(reason, `held: ${why}`);
const waits = (reason: HoldReason, why: string) => new PollWaits(reason, `held: ${why}`);
/** What an operator can do about a limit that a measurement does not fit. */
const reasonOf = ({ limit }: OverLimit): HoldReason =>
  limit === "databaseBytes" ? "no_room" : "budget";

const DAY_SEC = 86_400;

/** Keeps what `read` last came to for `ms`, for each process's guard and as long as it is `of` the same. */
function remembered<T>(ms: number) {
  const last = new WeakMap<StorageGuard, { at: number; of: string; value: Promise<T> }>();
  return (guard: StorageGuard, of: string, read: () => Promise<T>): Promise<T> => {
    const known = last.get(guard);
    if (known?.of === of && performance.now() - known.at < ms) return known.value;
    const value = read();
    const entry = { at: performance.now(), of, value };
    last.set(guard, entry);
    value.catch(() => last.get(guard) === entry && last.delete(guard));
    return value;
  };
}

/** The last 24 hours: every poll asks, and the sums hardly move. */
const dayUses = remembered<DayUse>(30_000);
const dayUseOf = (guard: StorageGuard, sql: postgres.Sql) =>
  dayUses(guard, "", () => readDayUse(sql));

/**
 * The series of the feeds beside one that stands still at a limit. Each of its ticks asks,
 * counting them reads the whole table of the latest readings, and a network hardly grows
 * meanwhile. Another set of feeds or another limit shows at once.
 */
const seriesBeside = remembered<Awaited<ReturnType<typeof measuredSeries>>>(5 * 60_000);

async function currentLimits(sql: postgres.Sql | Tx) {
  const [row] = await sql<{ capacity: Capacity }[]>`SELECT capacity FROM conditions.instance_state`;
  return row?.capacity ?? {};
}

const historyKept = (): HistoryKept => ({
  registry: productionRegistry(),
  hourlyDays: rollupRetentionDaysFromEnv(process.env).hourly,
});

/** The series whose readings are kept as history, as they were last written. */
const withHistory = (series: readonly StoredSeries[]) =>
  series.flatMap(({ property, component, kept }) =>
    kept > 0 ? [{ property, component, series: kept }] : [],
  );

/** Goes by what is stored and reserved now. What a history will still come to was the trial's to weigh. */
async function checkSpace(
  tx: Tx,
  limits: Capacity,
  extra: number,
  work: "bulk" | "events" | "readings",
) {
  if (limits.databaseBytes === undefined && work !== "bulk") return;
  if (limits.databaseBytes === undefined)
    throw held("no_limit", "a high-volume poll needs a database limit");
  const load = await databaseLoad(tx);
  if (work === "bulk" && (load.rollupLagSec ?? 0) > MAX_FRONTIER_AGE_SEC)
    throw held("rollups", "hourly rollups are more than a day behind");
  if (
    load.databaseBytes +
      load.reservedBytes +
      extra +
      reserveOf(limits) * (work === "events" ? 0.5 : 1) +
      maintenanceOf(limits) >
    limits.databaseBytes
  )
    throw held("no_room", "the database cannot fit another publication and its safety reserve");
}

/**
 * The operator's limit that a measured feed does not fit together with everything
 * else that is polled, if there is one. Each other feed counts as its polls are on
 * average, and one that stands still at a limit itself does not count. Closures, warnings and other events are never stopped by a day's limits.
 * The database has to hold what is in it, what other work has reserved and what the
 * history of all these feeds is still to grow by.
 */
async function overLimit(
  tx: Tx,
  feed: CatalogFeed,
  limits: Capacity,
  sample: TrialSample,
  role: string,
  {
    ownClaim = 0,
    seriesOf = (ids) => measuredSeries(tx, ids),
  }: {
    /** What it holds itself while it is measured, which goes back when it ends. */
    ownClaim?: number;
    /** What is stored of the other feeds. */
    seriesOf?: (ids: string[]) => ReturnType<typeof measuredSeries>;
  } = {},
): Promise<OverLimit | undefined> {
  const others = await tx<{ id: string; cadence: number | null; schedule: string | null }[]>`
    SELECT p.source_id AS id, s.cadence_sec AS cadence, p.schedule
      FROM conditions.source_approval p LEFT JOIN conditions.source s ON s.id = p.source_id
     WHERE p.blocked IS NULL AND p.review IS NOT NULL AND p.source_id <> ${feed.id}
       AND NOT EXISTS (SELECT 1 FROM conditions.storage_qualification q
                        WHERE q.source_id = p.source_id AND q.over_limit IS NOT NULL)`;
  if (limitsDays(limits) && workOf(feed) !== "events") {
    const history = await readPollCosts(
      tx,
      others.map(({ id }) => id),
    );
    const beside = await otherWork(tx);
    const all = { download: beside.download, wal: beside.wal, cpuMs: 0 };
    const add = (costs: ReturnType<typeof recurringCosts>, runs: number) => {
      all.download += costs.downloads?.expected ?? 0;
      all.wal += (costs.walMean ?? 0) * runs;
      all.cpuMs += (costs.cpuMsMean ?? 0) * runs;
    };
    for (const other of others) {
      const costs = history.get(other.id);
      const cadence = other.cadence ?? costs?.cadenceSec;
      if (!costs?.polls || !cadence) continue;
      add(recurringCosts(cadence, costs, undefined, other.schedule), DAY_SEC / cadence);
    }
    const runs = DAY_SEC / feed.cadenceSec;
    const own = recurringCosts(feed.cadenceSec, undefined, sample, scheduleKey(feed));
    add(own, runs);
    const factor = limits.deviceWriteFactor;
    const raised = sample.peakMemoryBytes;
    const judged: [OverLimit["limit"], number | undefined, number | undefined][] = [
      ["downloadPerDay", all.download, own.downloads?.expected],
      ["databaseWritesPerDay", all.wal, sample.wal * runs],
      [
        "deviceWritesPerDay",
        factor && all.wal * factor,
        factor === undefined ? undefined : sample.wal * runs * factor,
      ],
      ["cpuMsPerDay", all.cpuMs, sample.cpuMs === undefined ? undefined : sample.cpuMs * runs],
    ];
    // It answers for a peak it raised. Whether that can be read at all is asked before each poll.
    if (raised !== undefined && limits.peakMemoryBytes !== undefined) {
      const beside = peaksBeside((await readDayUse(tx)).peaks, role);
      judged.push(["peakMemoryBytes", beside + raised, raised]);
    }
    for (const [limit, needs, mine] of judged) {
      const allowed = (limits as Partial<Record<string, number>>)[limit];
      if (allowed === undefined) continue;
      if (mine === undefined) return { limit, allowed };
      if (needs !== undefined && needs > allowed) return { limit, allowed, needs, own: mine };
    }
  }
  const { databaseBytes } = limits;
  if (databaseBytes === undefined) return undefined;
  const load = await databaseLoad(tx);
  const stored = await seriesOf(others.map(({ id }) => id));
  const cadences = new Map(others.map(({ id, cadence }) => [id, cadence]));
  const full = (series: readonly SeriesCount[], cadenceSec: number) => {
    const rows = historyRows(series, cadenceSec, historyKept());
    return rows ? [historyBytes(rows, stored.rows)] : [];
  };
  const own = full(sample.series, feed.cadenceSec);
  const theirs = stored.series.flatMap((s) =>
    full(withHistory([s]), cadences.get(s.id) ?? DAY_SEC),
  );
  const needs = limitFor(
    load.databaseBytes +
      (load.reservedBytes - ownClaim) +
      historyToCome([...own, ...theirs], stored.history),
    limits,
  );
  return needs > databaseBytes
    ? {
        limit: "databaseBytes",
        allowed: databaseBytes,
        needs,
        own: historyToCome(own, { sample: 0, hour: 0 }),
      }
    : undefined;
}

/**
 * Whether a poll heard how things stand, and so measured the feed as it will run.
 * A record that was skipped or came too late changes nothing about that.
 */
const heard = (feed: CatalogFeed, asks: readonly string[], { answered }: Spent): boolean =>
  confirmingRoles(feed)
    .filter((role) => asks.includes(role))
    .every((role) => answered.includes(role));

/** Why a feed whose last trials came to nothing does not begin the next one yet, and what ended the last. */
async function untilRetry(sql: postgres.Sql, id: string, failures: number, retryAt: Date) {
  const [last] = await sql<{ error: string | null }[]>`
    SELECT error FROM conditions.source_poll_attempt
     WHERE source = ${id} AND purpose = 'poll' AND requests > 0
     ORDER BY attempted_at DESC, id DESC LIMIT 1`;
  return waits(
    "trial",
    `its last ${failures === 1 ? "trial" : `${failures} trials`} ended without a measurement` +
      `${last?.error ? ` (${last.error.replace(/^held: /, "")})` : ""}. ` +
      `The next one begins by itself after ${retryAt.toISOString()}. To try sooner, pause the feed and resume it`,
  );
}

/**
 * What a poll may ask for and take. A high-volume feed that was not measured as it
 * is read now polls as a trial, within the same bounds as ever after. One that ended
 * without a measurement is repeated by itself, later each time. Meanwhile the
 * endpoints that cannot measure the feed go on as ordinary polls: `asks` is what
 * of `due` this one is for. Throws {@link PollWaits} or {@link NoRoom} where nothing is.
 */
export async function pollSpace(
  guard: StorageGuard,
  sql: postgres.Sql,
  feed: CatalogFeed,
  permit: WorkPermit,
  {
    due = dataRoles(feed),
    missingInput,
  }: {
    due?: readonly string[];
    /** What a poll of these endpoints cannot do without and has not at hand. */
    missingInput?: (asks: readonly string[]) => string | undefined;
  } = {},
) {
  const reading = readingDigest(feed);
  const row = (await qualifications(sql, [feed.id])).get(feed.id);
  const mine = row?.reading === reading && row.role === permit.role;
  const sample = mine && isMeasured(row) ? row.sample : undefined;
  const recent = await largestPoll(sql, feed.id);
  const large = largeSource(feed) || !!row || isLarge(recent.bytes, laneLayout());
  const trial = large && !sample;
  const confirming = confirmingRoles(feed);
  let asks = due;
  let later: PollWaits | undefined;
  if (trial && mine && row.generation === permit.generation && row.retryAt) {
    asks = row.unfinished ? [] : due.filter((role) => !confirming.includes(role));
    later = await untilRetry(sql, feed.id, row.failures, row.retryAt);
    if (asks.length === 0) throw later;
  }
  const events = workOf(feed) === "events";
  const work = large ? "bulk" : workOf(feed);
  const capacity = await currentLimits(sql);
  if (sample && row?.overLimit) {
    const over = await sql.begin((tx) =>
      overLimit(tx, feed, capacity, sample, permit.role, {
        seriesOf: (ids) => seriesBeside(guard, ids.sort().join(" "), () => measuredSeries(tx, ids)),
      }),
    );
    if (over) throw waits(reasonOf(over), trialOver(over));
    await clearOverLimit(sql, feed.id);
  }
  if (limitsDays(capacity) && !events) {
    const { us, peakMemoryBytes } = await counters();
    const reads = { cpu: us !== undefined, memory: peakMemoryBytes !== undefined };
    const over = waitsForDay(feed.id, await dayUseOf(guard, sql), capacity, reads);
    if (over) throw waits("budget", dayOver(over));
  }
  const missing = missingInput?.(due);
  if (missing) throw new PollWaits("interval", missing);
  if (later && missingInput?.(asks)) throw later;
  const limits = large ? trialLimits(feed) : feed.acquisitionLimits;
  const reserved = large
    ? sample
      ? recent.bytes || sample.bytes
      : trialLimits(feed).bytes
    : Math.max(64 * 1024, recent.bytes);
  const walBefore = recent.wal || sample?.wal;
  let peak = workingSet(Math.max(1, reserved), walBefore);
  const db = await guard.admit(work, "database", peak.total);
  if (!db) throw held("interrupted", "a poll needs a storage reservation");
  let raw: Allocation | undefined;
  let attempt: Trial | undefined;
  /** A document was decoded, so whatever ends the poll now may end the next one too. */
  let decoded = false;
  /** What it measured and could not keep, since it does not fit the operator's limits. */
  let stopped: { sample: TrialSample; over: OverLimit } | undefined;
  const settle = async () => {
    if (stopped) await attempt?.stopped(stopped.sample, stopped.over);
    // Hardly anything came, as from a publisher that is away. That harms nothing if it is repeated.
    else if (!decoded && spentBy(permit).receivedBytes < LARGE_BYTES) await attempt?.ended();
  };
  const release = async () => {
    try {
      await settle();
    } catch (err) {
      // It stays as it was noted at first: one that nobody saw end.
      coreLog.warn(`[storage] ${feed.id}: the end of its trial was not stored:`, err);
    } finally {
      await Promise.all([db.release(), raw?.release()]);
    }
  };
  try {
    if (factsOf(feed).retention.acquisition === "disk")
      raw = await guard.admit("readings", "raw", reserved * 2);
    const measures = asks.some((role) => confirming.includes(role));
    if (trial) attempt = await Trial.begin(sql, permit, reading, row, { measures, events });
    const before = await counters();
    const measure = async () => {
      const after = await counters();
      return {
        ...(before.us !== undefined && after.us !== undefined && after.us >= before.us
          ? { cpuMs: Math.ceil((after.us - before.us) / 1000) }
          : {}),
        ...(after.peakMemoryBytes === undefined ? {} : { peakMemoryBytes: after.peakMemoryBytes }),
        ...(before.peakMemoryBytes !== undefined &&
        after.peakMemoryBytes !== undefined &&
        after.peakMemoryBytes > before.peakMemoryBytes
          ? { raisedMemory: true as const }
          : {}),
      };
    };
    let measured: ReturnType<typeof measure> | undefined;
    const roleCounters = () => (measured ??= measure());
    const started = performance.now();
    const spent = spentBy(permit);
    let nextCheck = 0;
    let nextTime = 0;
    let charged = reserved;
    let seen = 0;
    const resize = async (bytes: number, largeDecode = false, ahead = 0) => {
      seen = Math.max(seen, bytes);
      if (!large && (largeDecode || seen >= LARGE_BYTES)) {
        // Keep this, so that the next poll has the bounds of a trial.
        await noteLarge(sql, permit, reading);
        throw held("trial", "unexpected large payload. The next poll is a bounded trial");
      }
      charged = Math.max(charged, seen + ahead);
      peak = workingSet(charged, walBefore);
      await db.resize(peak.total);
      await raw?.resize(charged * 2);
    };
    const checkTime = () => {
      if (large && limits && performance.now() - started >= limits.deadlineSec * 1000)
        throw held("allowance", "poll exceeded its acquisition deadline");
    };
    let dispatches = 0;
    spent.storage = {
      // Only another reader has something to make of an answer that is unchanged.
      forceBody:
        trial &&
        !(row && row.reading !== reading && row.sample?.requestDigest === requestDigest(feed)),
      counters: roleCounters,
      dispatch() {
        checkTime();
        if (
          large &&
          limits &&
          (++dispatches > limits.requests || spent.receivedBytes >= limits.bytes)
        )
          throw held("allowance", "poll exhausted its acquisition allowance");
      },
      async prepare(decodedBytes, overhead) {
        checkTime();
        // An unexpectedly large decoded publication needs the same approval
        // and trial as a large download. Row overhead and retirements only
        // affect the database reservation, never a feed's qualification.
        if (!large && decodedBytes >= LARGE_BYTES) await resize(decodedBytes, true);
        peak = workingSet(Math.max(charged, decodedBytes + overhead), walBefore);
        await db.resize(peak.total);
      },
      async hold(tx, batchBytes) {
        checkTime();
        if (
          large &&
          limits &&
          (spent.receivedBytes > limits.bytes || spent.requests > limits.requests)
        )
          throw held("allowance", "poll exceeded its acquisition allowance");
        await db.hold(tx);
        if (batchBytes !== undefined && batchBytes > peak.stageBytes)
          throw held("no_room", "a sealed batch exceeds the reserved staging space");
        const extra =
          batchBytes === undefined ? 0 : await batchExcess(tx, permit, batchBytes, peak.walBytes);
        await checkSpace(tx, await currentLimits(tx), extra, work);
      },
      async finish(tx, terminal: AttemptTerminal, complete) {
        checkTime();
        const now = await currentLimits(tx);
        if (!large && now.databaseBytes === undefined) return;
        const [log] = await tx<
          { wal: string }[]
        >`SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),${spent.walFrom}::pg_lsn)::bigint AS wal`;
        const wal = Number(log?.wal);
        if (!Number.isSafeInteger(wal) || wal < 0)
          throw held("unmeasured", "WAL measurement unavailable");
        const excess = Math.max(0, wal - peak.walBytes);
        await checkSpace(tx, now, excess, work);
        if (!large || sample) return;
        const outputs = (terminal.inserted ?? 0) + (terminal.updated ?? 0);
        // Most publishers have records that cannot be used. One that had nothing else to
        // publish has measured no publication, whatever still stands of the ones before it.
        const published = (terminal.rejected ?? 0) === 0 || (terminal.accepted ?? 0) > 0;
        const measured =
          measures &&
          terminal.networkValidated &&
          terminal.outcome !== "validated_unchanged" &&
          spent.requests > 0 &&
          published &&
          (complete || (terminal.outcome !== "partial" && heard(feed, asks, spent)));
        // What it brought is published like that of any poll. Only the trial comes again.
        if (!measured) return attempt?.ended(tx);
        // The number of writes says nothing about how many series keep a history.
        const series = withHistory((await measuredSeries(tx, [feed.id])).series);
        if (historyRows(series, feed.cadenceSec, historyKept()) === undefined)
          throw held("trial", "cannot bound the retention of a high-volume trial");
        const after = await roleCounters();
        const lately = (await readPollCosts(tx, [feed.id])).get(feed.id)?.byRole;
        const reached: TrialSample = {
          requestDigest: requestDigest(feed),
          transfers: trialTransfers(feed, transfersOf(spent), row?.sample, lately),
          series,
          bytes: spent.receivedBytes,
          wal,
          outputs,
          durationMs: Math.ceil(performance.now() - started),
          ...(after.cpuMs === undefined ? {} : { cpuMs: after.cpuMs }),
          // One that stood before it is not this feed's, and stays until the container restarts.
          ...(after.raisedMemory ? { peakMemoryBytes: after.peakMemoryBytes } : {}),
        };
        // Serialize trials, so that two at once cannot both take the last of a limit.
        await tx`SELECT pg_advisory_xact_lock(hashtext('openconditions'),hashtext('qualification'))`;
        const declared = await currentLimits(tx);
        const over = await overLimit(tx, feed, declared, reached, permit.role, {
          ownClaim: peak.total,
        });
        if (over) {
          stopped = { sample: reached, over };
          throw held(reasonOf(over), trialOver(over));
        }
        await attempt?.measured(tx, reached);
      },
    };
    return {
      limits,
      trial,
      asks,
      progress: async (bytes: number) => {
        if (bytes < nextCheck && bytes <= charged && performance.now() < nextTime) return;
        nextCheck = bytes + 4 * MIB;
        nextTime = performance.now() + 5000;
        // A fast stream gets room for its next chunk before crossing the last estimate.
        await resize(
          bytes,
          false,
          bytes >= charged ? Math.min(4 * MIB, Math.max(0, (limits?.bytes ?? bytes) - bytes)) : 0,
        );
      },
      room: (weight: Weight) => {
        decoded = true;
        return resize(weight.bytes, weight.large);
      },
      release,
      /**
       * Leaves a trial that its process was stopped in to the next one, as if it had not
       * begun. A crash keeps it counted: nobody is left to tell whether the trial was
       * what brought the process down.
       */
      async giveBack() {
        // One that was measured and did not fit is over, whatever stops now.
        if (stopped) return;
        await attempt?.giveBack().catch((err: unknown) => {
          coreLog.warn(`[storage] ${feed.id}: its trial was not returned:`, err);
        });
      },
    };
  } catch (err) {
    await release();
    throw err;
  }
}
