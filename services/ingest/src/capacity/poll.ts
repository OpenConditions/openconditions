import { coreLog } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { rollupRetentionDaysFromEnv } from "@openconditions/storage";
import type postgres from "postgres";
import { pollKey, readingDigest, requestDigest, scheduleKey } from "../acquisition/execution.js";
import type { AttemptTerminal, WorkPermit } from "../authority/permit.js";
import { type Spent, spentBy, transfersOf } from "../authority/spent.js";
import { factsOf } from "../domains.js";
import { isLarge, LARGE_BYTES, laneLayout } from "../importers/lanes.js";
import type { Weight } from "../importers/work-turn.js";
import { confirmingRoles } from "../pipeline/confirmation.js";
import { dataRoles, liveRoles } from "../pipeline/run-types.js";
import { type DayUse, limitsDays, peaksBeside, readDayUse, waitsForDay } from "./day.js";
import { storedBytes } from "./estimate.js";
import { NoRoom, type StorageGuard } from "./guard.js";
import { workOf } from "./held-polls.js";
import { type Capacity, reserveOf } from "./limits.js";
import { largestPoll, measuredSeries, otherWork, readPollCosts } from "./measured.js";
import { dayOver, type OverLimit, trialOver } from "./over-limit.js";
import { batchExcess } from "./publication.js";
import { recurringCosts, trialTransfers } from "./recurring.js";
import type { Allocation, Hold, HoldReason } from "./reservations.js";
import {
  largeSource,
  MAX_FRONTIER_AGE_SEC,
  MIB,
  maintenanceOf,
  type TrialSample,
  trialLimits,
  workingSet,
} from "./sizing.js";
import { counters, databaseLoad } from "./telemetry.js";
import {
  clearOverLimit,
  isMeasured,
  noteLarge,
  qualifications,
  storeGrowth,
  Trial,
} from "./trials.js";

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

/** How old the sums of a day may be that a poll is judged by. */
const DAY_USE_MS = 30_000;
const dayUses = new WeakMap<StorageGuard, { at: number; use: Promise<DayUse> }>();

/** The last 24 hours as this process last added them up: every poll asks, and the sums hardly move. */
function dayUseOf(guard: StorageGuard, sql: postgres.Sql): Promise<DayUse> {
  const known = dayUses.get(guard);
  if (known && performance.now() - known.at < DAY_USE_MS) return known.use;
  const use = readDayUse(sql);
  dayUses.set(guard, { at: performance.now(), use });
  use.catch(() => dayUses.delete(guard));
  return use;
}

async function currentLimits(sql: postgres.Sql | Tx) {
  const [row] = await sql<{ capacity: Capacity }[]>`SELECT capacity FROM conditions.instance_state`;
  return row?.capacity ?? {};
}

/** Count retained samples and rollups, including before autovacuum first analyzes their tables. */
async function projectedHistory(tx: Tx, feed: CatalogFeed) {
  const { series, rows } = await measuredSeries(tx, [feed.id]);
  if (!series.length) return 0;
  const history = storedBytes(
    feed,
    feed,
    { series, records: 0 },
    { record: 1024, latest: 1024, sample: 1024, hour: 1024, ...rows },
    { registry: productionRegistry(), hourlyDays: rollupRetentionDaysFromEnv(process.env).hourly },
  );
  if (history.high === undefined)
    throw held("trial", "cannot bound the retention of a high-volume trial");
  return Math.ceil(history.high - history.low);
}

async function checkSpace(
  tx: Tx,
  limits: Capacity,
  extra = 0,
  work: "bulk" | "events" | "readings" = "bulk",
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

/** What the history of the other measured feeds will still come to. */
async function otherGrowth(tx: Tx, id: string) {
  const [row] = await tx<{ bytes: number }[]>`
    SELECT COALESCE(sum((q.sample->>'growthBytes')::float8), 0)::float8 AS bytes
      FROM conditions.source_approval p
      JOIN conditions.storage_qualification q ON q.source_id = p.source_id
     WHERE p.blocked IS NULL AND p.review IS NOT NULL AND p.source_id <> ${id}
       AND q.measured_at IS NOT NULL AND q.over_limit IS NULL`;
  return row?.bytes ?? 0;
}

/**
 * The operator's limit that a measured feed does not fit together with everything
 * else that is polled, if there is one. Each other feed counts as its polls are on
 * average, and one that stands still at a limit itself does not count. Closures, warnings and other events are never stopped by a day's limits.
 */
async function overLimit(
  tx: Tx,
  feed: CatalogFeed,
  limits: Capacity,
  sample: TrialSample,
  role: string,
  /** What it holds itself while it is measured, which goes back when it ends. */
  ownClaim = 0,
): Promise<OverLimit | undefined> {
  if (limitsDays(limits) && workOf(feed) !== "events") {
    const others = await tx<{ id: string; cadence: number | null; schedule: string | null }[]>`
      SELECT p.source_id AS id, s.cadence_sec AS cadence, p.schedule
        FROM conditions.source_approval p LEFT JOIN conditions.source s ON s.id = p.source_id
       WHERE p.blocked IS NULL AND p.review IS NOT NULL AND p.source_id <> ${feed.id}
         AND NOT EXISTS (SELECT 1 FROM conditions.storage_qualification q
                          WHERE q.source_id = p.source_id AND q.over_limit IS NOT NULL)`;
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
      add(recurringCosts(cadence, costs, undefined, other.schedule), 86400 / cadence);
    }
    const runs = 86400 / feed.cadenceSec;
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
  const claims = load.reservedBytes - ownClaim;
  const beside = load.databaseBytes + claims + (await otherGrowth(tx, feed.id));
  const needs = beside + sample.growthBytes + reserveOf(limits) + maintenanceOf(limits);
  return needs > databaseBytes
    ? { limit: "databaseBytes", allowed: databaseBytes, needs, own: sample.growthBytes }
    : undefined;
}

/**
 * Whether a poll heard how things stand, and so measured the feed as it will run.
 * A record that was skipped or came too late changes nothing about that. A poll
 * outside the schedule notes only the endpoints that came whole.
 */
function heard(feed: CatalogFeed, asks: readonly string[], { answers, byRole }: Spent): boolean {
  const live = liveRoles(feed);
  const answered = (role: string) =>
    answers
      ? answers.keys.includes(pollKey(feed, role))
      : byRole?.[role] !== undefined || !live.includes(role);
  return confirmingRoles(feed)
    .filter((role) => asks.includes(role))
    .every(answered);
}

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
    const over = await sql.begin((tx) => overLimit(tx, feed, capacity, sample, permit.role));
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
    else if (sample)
      await sql.begin(async (tx) =>
        checkSpace(tx, capacity, (await otherGrowth(tx, feed.id)) + sample.growthBytes),
      );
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
        if (!large) return;
        // The number of writes says nothing about the retained population or its row widths.
        const growthBytes = await projectedHistory(tx, feed);
        if (sample) {
          await checkSpace(tx, now, excess + (await otherGrowth(tx, feed.id)) + growthBytes);
          if (growthBytes !== sample.growthBytes) await storeGrowth(tx, feed.id, growthBytes);
          return;
        }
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
        const after = await roleCounters();
        const lately = (await readPollCosts(tx, [feed.id])).get(feed.id)?.byRole;
        const reached: TrialSample = {
          requestDigest: requestDigest(feed),
          transfers: trialTransfers(feed, transfersOf(spent), row?.sample, lately),
          growthBytes,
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
        const over = await overLimit(tx, feed, declared, reached, permit.role, peak.total);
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
