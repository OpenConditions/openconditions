import { coreLog } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { rollupRetentionDaysFromEnv } from "@openconditions/storage";
import type postgres from "postgres";
import { executionDigest, requestDigest, scheduleKey } from "../acquisition/execution.js";
import { knownCommit } from "../authority/known-commit.js";
import { type AttemptTerminal, holdPermit, type WorkPermit } from "../authority/permit.js";
import { spentBy, transfersOf } from "../authority/spent.js";
import { factsOf } from "../domains.js";
import { isLarge, LARGE_BYTES, laneLayout } from "../importers/lanes.js";
import type { Weight } from "../importers/work-turn.js";
import { storedBytes } from "./estimate.js";
import { NoRoom, type StorageGuard } from "./guard.js";
import { workOf } from "./held-polls.js";
import { type Capacity, reserveOf } from "./limits.js";
import { largestPoll, measuredSeries, otherWork, readPollCosts } from "./measured.js";
import { batchExcess } from "./publication.js";
import { recurringCosts, transferPeaks } from "./recurring.js";
import type { Allocation, HoldReason } from "./reservations.js";
import {
  largeSource,
  MAX_FRONTIER_AGE_SEC,
  MIB,
  maintenanceOf,
  type TrialSample,
  trialLimits,
  workingSet,
} from "./sizing.js";
import { counters, databaseLoad, QUALIFICATION_DAYS, qualifications } from "./telemetry.js";

type Tx = postgres.TransactionSql;
export class QualificationHeld extends NoRoom {}
const held = (reason: HoldReason, why: string) => new NoRoom(reason, `held: ${why}`);

/**
 * A spent trial is deliberately durable even when the owner dies before
 * fetching. What was measured before it stays beside the claim until a trial succeeds.
 */
async function startTrial(sql: postgres.Sql, feed: CatalogFeed, permit: WorkPermit) {
  const { attemptId, role, generation, approvalEpoch } = permit;
  await knownCommit(sql, async (tx) => {
    await holdPermit(tx, permit, "share");
    const claimed = await tx`
      INSERT INTO conditions.storage_qualification AS q
        (source_id,execution,schedule,generation,epoch,role,attempt_id)
      SELECT source_id,execution,schedule,generation,epoch,${role},${attemptId}
        FROM conditions.source_approval WHERE source_id=${feed.id}
          AND generation=${generation} AND epoch=${approvalEpoch}
          AND execution=${executionDigest(feed)} AND schedule=${scheduleKey(feed)}
      ON CONFLICT(source_id) DO UPDATE SET execution=excluded.execution,schedule=excluded.schedule,
        generation=excluded.generation,epoch=excluded.epoch,role=excluded.role,attempt_id=excluded.attempt_id,
        measured_at=NULL,sample=NULL,prior_sample=COALESCE(q.sample,q.prior_sample)
      WHERE (q.execution,q.generation,q.epoch,q.role) IS DISTINCT FROM
        (excluded.execution,excluded.generation,excluded.epoch,excluded.role)`;
    if (claimed.count !== 1)
      throw held(
        "trial",
        "a new qualification requires a current selection and a fresh approval generation",
      );
  });
}

async function currentLimits(tx: Tx) {
  const [row] = await tx<{ capacity: Capacity }[]>`SELECT capacity FROM conditions.instance_state`;
  return row?.capacity ?? {};
}

const hasDailyBudget = (limits: Capacity) =>
  limits.downloadPerDay !== undefined ||
  limits.databaseWritesPerDay !== undefined ||
  limits.deviceWritesPerDay !== undefined ||
  limits.cpuMsPerDay !== undefined ||
  limits.peakMemoryBytes !== undefined;

/** Price every selected source once. The current poll has not yet closed its attempt. */
async function checkBudgets(
  tx: Tx,
  feed: CatalogFeed,
  limits: Capacity,
  sample: TrialSample | undefined,
  role: string,
) {
  const daily = hasDailyBudget(limits);
  const rows = await tx<
    {
      id: string;
      sample: TrialSample | null;
      role: string;
      cadence: number | null;
      schedule: string | null;
    }[]
  >`
    SELECT p.source_id AS id,q.sample,CASE WHEN p.delegated THEN 'heavy' ELSE 'primary' END AS role,
           s.cadence_sec AS cadence,p.schedule
      FROM conditions.source_approval p
      LEFT JOIN conditions.source s ON s.id=p.source_id
      LEFT JOIN conditions.storage_qualification q
        ON (p.source_id,p.execution,p.generation,p.epoch) =
          (q.source_id,q.execution,q.generation,q.epoch)
       AND q.role=CASE WHEN p.delegated THEN 'heavy' ELSE 'primary' END
       AND q.measured_at BETWEEN clock_timestamp()-make_interval(days=>${QUALIFICATION_DAYS}) AND clock_timestamp()
     WHERE p.blocked IS NULL AND p.review IS NOT NULL AND p.source_id<>${feed.id}
       AND (${daily} OR q.sample IS NOT NULL)`;
  const selection = [
    ...rows,
    {
      id: feed.id,
      role,
      sample: sample ?? null,
      cadence: feed.cadenceSec,
      schedule: scheduleKey(feed),
    },
  ];
  const attempts = daily
    ? await readPollCosts(
        tx,
        selection.map((s) => s.id),
      )
    : undefined;
  const peaks = new Map<string, number>();
  let { download, wal } = daily ? await otherWork(tx) : { download: 0, wal: 0 };
  let cpu = 0,
    growth = 0;
  for (const entry of selection) {
    const s = entry.sample ?? undefined;
    growth += s?.growthBytes ?? 0;
    const history = attempts?.get(entry.id);
    // A feed that has not run yet can take its bounded trial. It must pass this same check to publish.
    if (!daily || (!s && !history?.polls)) continue;
    const cadence = entry.cadence ?? s?.cadenceSec ?? history?.cadenceSec;
    if (!cadence) throw held("budget", "a measured source has no poll cadence");
    const costs = recurringCosts(cadence, history, s, entry.schedule);
    const runs = 86400 / cadence;
    download += history?.unmeasured ? Infinity : (costs.downloads?.high ?? 0);
    wal += (costs.wal ?? 0) * runs;
    cpu += (s && s.cpuMs === undefined ? Infinity : (costs.cpuMs ?? Infinity)) * runs;
    const peak =
      s && s.peakMemoryBytes === undefined ? Infinity : (costs.peakMemoryBytes ?? Infinity);
    peaks.set(entry.role, Math.max(peaks.get(entry.role) ?? 0, peak));
  }
  const memory = [...peaks.values()].reduce((a, b) => a + b, 0);
  if (limits.downloadPerDay !== undefined && download > limits.downloadPerDay)
    throw held(
      "budget",
      "selected downloads exceed the daily budget or transfer telemetry is missing",
    );
  if (limits.databaseWritesPerDay !== undefined && wal > limits.databaseWritesPerDay)
    throw held("budget", "selected WAL exceeds the daily budget");
  if (
    limits.deviceWritesPerDay !== undefined &&
    (limits.deviceWriteFactor === undefined ||
      wal * limits.deviceWriteFactor > limits.deviceWritesPerDay)
  )
    throw held(
      "budget",
      "estimated device writes exceed the daily budget or the device factor is missing",
    );
  if (limits.cpuMsPerDay !== undefined && cpu > limits.cpuMsPerDay)
    throw held("budget", "CPU exceeds its budget or cgroup telemetry is missing");
  if (limits.peakMemoryBytes !== undefined && memory > limits.peakMemoryBytes)
    throw held("budget", "memory exceeds its budget or cgroup telemetry is missing");
  return growth;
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

/** Claim before acquisition. Recheck staged bytes, the decode and the publication under the same claim. */
export async function pollSpace(
  guard: StorageGuard,
  sql: postgres.Sql,
  feed: CatalogFeed,
  permit: WorkPermit,
  checkInputs?: (trial: boolean) => void,
) {
  const previous = (await qualifications(sql, [feed.id])).get(feed.id);
  const owner =
    previous && previous.epoch === permit.approvalEpoch && previous.role === permit.role
      ? previous
      : undefined;
  // executionDigest already binds intervals that affect decoding. A timer
  // alone neither discards a measurement nor reopens a spent trial.
  const same =
    owner && owner.execution === executionDigest(feed) && owner.generation === permit.generation;
  const sample = same ? owner.sample : undefined;
  const evidence = previous?.sample ?? previous?.evidence;
  // A replacement reader must qualify its own decode and publication. Only
  // the measured transfers for the very same requests can carry over.
  const transfer =
    owner &&
    owner.execution !== executionDigest(feed) &&
    owner.sample?.requestDigest === requestDigest(feed) &&
    owner.sample.coldBytes > 0
      ? owner.sample
      : sample;
  const knownLarge = largeSource(feed) || !!previous;
  const previousBytes = knownLarge ? 0 : await largestPoll(sql, feed.id);
  const large = knownLarge || (previousBytes > 0 && isLarge(previousBytes, laneLayout()));
  if (same && !sample)
    throw new QualificationHeld(
      "trial",
      "held: storage qualification failed, expired or is running. Check costs, then pause and resume to retry",
    );
  const trial = large && !sample;
  checkInputs?.(trial);
  const limits = large ? trialLimits(feed) : feed.acquisitionLimits;
  const reserved = large
    ? (sample?.bytes ?? trialLimits(feed).bytes)
    : Math.max(64 * 1024, previousBytes);
  let peak = workingSet(reserved, sample?.wal);
  const work = large ? "bulk" : workOf(feed);
  const db = await guard.admit(work, "database", peak.total);
  if (!db) throw held("interrupted", "a poll needs a storage reservation");
  let raw: Allocation | undefined;
  const release = async () => {
    await Promise.all([db.release(), raw?.release()]);
  };
  try {
    if (factsOf(feed).retention.acquisition === "disk")
      raw = await guard.admit("readings", "raw", reserved * 2);
    if (trial) await startTrial(sql, feed, permit);
    else
      await sql.begin(async (tx) => {
        const capacity = await currentLimits(tx);
        if (!large && !hasDailyBudget(capacity)) return;
        const growth = await checkBudgets(tx, feed, capacity, sample, permit.role);
        if (large) await checkSpace(tx, capacity, growth);
      });
    const before = await counters();
    const measure = async () => {
      const after = await counters();
      return {
        ...(before.us !== undefined && after.us !== undefined && after.us >= before.us
          ? { cpuMs: Math.ceil((after.us - before.us) / 1000) }
          : {}),
        ...(after.peakMemoryBytes === undefined ? {} : { peakMemoryBytes: after.peakMemoryBytes }),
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
        // Persist this discovery so a fresh approval can start a bounded trial.
        await startTrial(sql, feed, permit);
        throw held("trial", "unexpected large payload needs storage qualification");
      }
      charged = Math.max(charged, seen + ahead);
      peak = workingSet(charged, sample?.wal);
      await db.resize(peak.total);
      await raw?.resize(charged * 2);
    };
    const checkTime = () => {
      if (large && limits && performance.now() - started >= limits.deadlineSec * 1000)
        throw held("allowance", "poll exceeded its acquisition deadline");
    };
    let dispatches = 0;
    spent.storage = {
      forceBody: large && !transfer,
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
        peak = workingSet(Math.max(charged, decodedBytes + overhead), sample?.wal);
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
        const capacity = await currentLimits(tx);
        if (!large && capacity.databaseBytes === undefined && !hasDailyBudget(capacity)) return;
        const [row] = await tx<
          { wal: string }[]
        >`SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),${spent.walFrom}::pg_lsn)::bigint AS wal`;
        const wal = Number(row?.wal);
        if (!Number.isSafeInteger(wal) || wal < 0)
          throw held("unmeasured", "WAL measurement unavailable");
        const excess = Math.max(0, wal - peak.walBytes);
        await checkSpace(tx, capacity, excess, work);
        if (!large && !hasDailyBudget(capacity)) return;
        const outputs = (terminal.inserted ?? 0) + (terminal.updated ?? 0);
        // Most publishers have records that cannot be used. The poll reports them. Only
        // one that had nothing else to publish has measured no publication, whatever
        // still stands of the ones before it.
        const published = (terminal.rejected ?? 0) === 0 || (terminal.accepted ?? 0) > 0;
        const qualifies =
          complete &&
          (terminal.partitions?.failed ?? 0) === 0 &&
          terminal.networkValidated &&
          published &&
          !spent.unmeasured &&
          spent.requests > 0 &&
          (!!sample ||
            (terminal.outcome !== "validated_unchanged" &&
              (spent.receivedBytes > 0 || (!!transfer && terminal.published))));
        if (large && !qualifies && !sample)
          throw held("trial", "qualification requires a complete, measured publication");
        if (spent.unmeasured && capacity.downloadPerDay !== undefined)
          throw held("budget", "transfer telemetry is missing");
        // The number of writes says nothing about the retained population or its row widths.
        const growthBytes = large ? await projectedHistory(tx, feed) : 0;
        const after = await roleCounters();
        const { cpuMs } = after;
        const recent = trial
          ? (await readPollCosts(tx, [feed.id])).get(feed.id)?.byRole
          : undefined;
        // Retained inputs are not sent again, but a cold start would need them.
        const cold = evidence?.requestDigest === requestDigest(feed) ? evidence.coldBytes : 0;
        const reading: TrialSample = {
          requestDigest: requestDigest(feed),
          transfers: transferPeaks(feed, transfersOf(spent), evidence, recent),
          growthBytes,
          coldBytes: transfer?.coldBytes ?? Math.max(cold, spent.receivedBytes),
          bytes: Math.max(transfer?.bytes ?? 0, spent.receivedBytes),
          wal: Math.max(sample?.wal ?? 0, wal),
          outputs: sample?.outputs ?? outputs,
          durationMs: sample?.durationMs ?? Math.ceil(performance.now() - started),
          cadenceSec: feed.cadenceSec,
          ...(cpuMs === undefined ? {} : { cpuMs: Math.max(sample?.cpuMs ?? 0, cpuMs) }),
          ...(after.peakMemoryBytes === undefined
            ? {}
            : { peakMemoryBytes: Math.max(sample?.peakMemoryBytes ?? 0, after.peakMemoryBytes) }),
        };
        // Serialize promotions so concurrent roles cannot both spend the last daily allowance.
        await tx`SELECT pg_advisory_xact_lock(hashtext('openconditions'),hashtext('qualification'))`;
        const latest = await currentLimits(tx);
        const growth = await checkBudgets(tx, feed, latest, reading, permit.role);
        await checkSpace(tx, latest, excess + (large ? growth : 0), work);
        if (!large || !qualifies) return;
        // A pacing change locks the approval before moving its claim. Follow
        // that order here too. guardEffects rechecks the permit at commit.
        await holdPermit(tx, permit, "update");
        checkTime();
        const updated =
          await tx`UPDATE conditions.storage_qualification SET measured_at=clock_timestamp(),schedule=${scheduleKey(feed)},
          sample=${tx.json(reading as never)},prior_sample=NULL WHERE source_id=${feed.id} AND generation=${permit.generation}
          AND epoch=${permit.approvalEpoch} AND execution=${executionDigest(feed)}
          AND role=${permit.role} AND (${!!sample} OR attempt_id=${permit.attemptId})`;
        if (updated.count !== 1)
          throw held("interrupted", "qualification changed during publication");
      },
    };
    return {
      limits,
      trial,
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
      room: ({ bytes, large }: Weight) => resize(bytes, large),
      release,
      /**
       * Leaves a trial that its process was stopped in to the next one. A crash keeps it
       * spent: nobody is left to tell whether the trial was what brought the process down.
       */
      async giveBack() {
        if (!trial) return;
        await sql`UPDATE conditions.storage_qualification SET generation=0
          WHERE source_id=${feed.id} AND attempt_id=${permit.attemptId} AND sample IS NULL`.catch(
          (err: unknown) => coreLog.warn(`[ingest] ${feed.id}: storage trial not returned:`, err),
        );
      },
    };
  } catch (err) {
    await release();
    throw err;
  }
}
