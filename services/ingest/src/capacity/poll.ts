import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { rollupRetentionDaysFromEnv } from "@openconditions/storage";
import type postgres from "postgres";
import { executionDigest, scheduleKey } from "../acquisition/execution.js";
import { knownCommit } from "../authority/known-commit.js";
import { type AttemptTerminal, holdPermit, type WorkPermit } from "../authority/permit.js";
import { spentBy } from "../authority/spent.js";
import { factsOf } from "../domains.js";
import { isLarge, LARGE_BYTES, laneLayout } from "../importers/lanes.js";
import type { Weight } from "../importers/work-turn.js";
import { storedBytes } from "./estimate.js";
import { NoRoom, type StorageGuard } from "./guard.js";
import { workOf } from "./held-polls.js";
import { type Capacity, reserveOf } from "./limits.js";
import { largestPoll, readMeasured } from "./measured.js";
import { batchExcess } from "./publication.js";
import type { Allocation } from "./reservations.js";
import {
  largeSource,
  MAX_FRONTIER_AGE_SEC,
  MIB,
  maintenanceOf,
  type TrialSample,
  trialLimits,
  workingSet,
} from "./sizing.js";
import { counters, databaseLoad, qualifications } from "./telemetry.js";

type Tx = postgres.TransactionSql;
export class QualificationHeld extends NoRoom {}
const held = (why: string) => new NoRoom(`held: ${why}`);

/** A spent trial is deliberately durable even when the owner dies before fetching. */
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
        measured_at=NULL,sample=NULL
      WHERE (q.execution,q.schedule,q.generation,q.epoch,q.role) IS DISTINCT FROM
        (excluded.execution,excluded.schedule,excluded.generation,excluded.epoch,excluded.role)`;
    if (claimed.count !== 1)
      throw held(
        "a new qualification requires a current selection and a fresh approval generation",
      );
  });
}

async function currentLimits(tx: Tx) {
  const [row] = await tx<{ capacity: Capacity }[]>`SELECT capacity FROM conditions.instance_state`;
  return row?.capacity ?? {};
}

/** The sample must fit alongside the other qualified feeds, even after a limit is lowered. */
async function checkBudgets(
  tx: Tx,
  feed: CatalogFeed,
  limits: Capacity,
  sample: TrialSample,
  role: string,
) {
  const rows = await tx<{ sample: TrialSample; role: string }[]>`
    SELECT q.sample,q.role FROM conditions.storage_qualification q
      JOIN conditions.source_approval p USING(source_id,execution,schedule,generation,epoch)
     WHERE p.blocked IS NULL AND p.review IS NOT NULL AND q.source_id<>${feed.id}
       AND q.measured_at BETWEEN clock_timestamp()-interval '7 days' AND clock_timestamp()`;
  const peaks = new Map<string, number>();
  let download = 0,
    wal = 0,
    cpu = 0,
    growth = 0;
  for (const entry of [...rows, { role, sample }]) {
    const s = entry.sample;
    const runs = 86400 / s.cadenceSec;
    download += s.bytes * runs;
    growth += s.growthBytes;
    wal += s.wal * runs;
    cpu += (s.cpuMs ?? Infinity) * runs;
    peaks.set(entry.role, Math.max(peaks.get(entry.role) ?? 0, s.peakMemoryBytes ?? Infinity));
  }
  const memory = [...peaks.values()].reduce((a, b) => a + b, 0);
  if (limits.downloadPerDay !== undefined && download > limits.downloadPerDay)
    throw held("qualified downloads exceed the daily budget");
  if (limits.databaseWritesPerDay !== undefined && wal > limits.databaseWritesPerDay)
    throw held("qualified WAL exceeds the daily budget");
  if (
    limits.deviceWritesPerDay !== undefined &&
    (limits.deviceWriteFactor === undefined ||
      wal * limits.deviceWriteFactor > limits.deviceWritesPerDay)
  )
    throw held("estimated device writes exceed the daily budget or the device factor is missing");
  if (limits.cpuMsPerDay !== undefined && cpu > limits.cpuMsPerDay)
    throw held("CPU exceeds its budget or cgroup telemetry is missing");
  if (limits.peakMemoryBytes !== undefined && memory > limits.peakMemoryBytes)
    throw held("memory exceeds its budget or cgroup telemetry is missing");
  if (limits.peerEgressPerDay !== undefined) {
    const [grant] =
      await tx`SELECT 1 FROM conditions.federation_grant WHERE closed_at IS NULL AND expires_at>clock_timestamp() LIMIT 1`;
    if (grant) throw held("peer egress cannot be verified against its declared budget");
  }
  return growth;
}

/** Count retained samples and rollups, including before autovacuum first analyzes their tables. */
async function projectedHistory(tx: Tx, feed: CatalogFeed) {
  const { feeds, rows } = await readMeasured(tx, [feed.id]);
  const history = storedBytes(
    feed,
    feed,
    feeds.get(feed.id),
    { record: 1024, latest: 1024, sample: 1024, hour: 1024, ...rows },
    { registry: productionRegistry(), hourlyDays: rollupRetentionDaysFromEnv(process.env).hourly },
  );
  if (history.high === undefined) throw held("cannot bound the retention of a high-volume trial");
  return Math.ceil(history.high - history.low);
}

async function checkSpace(
  tx: Tx,
  limits: Capacity,
  extra = 0,
  work: "bulk" | "events" | "readings" = "bulk",
) {
  if (limits.databaseBytes === undefined && work !== "bulk") return;
  if (limits.databaseBytes === undefined) throw held("a high-volume poll needs a database limit");
  const load = await databaseLoad(tx);
  if (work === "bulk" && (load.rollupLagSec ?? 0) > MAX_FRONTIER_AGE_SEC)
    throw held("hourly rollups are more than a day behind");
  if (
    load.databaseBytes +
      load.reservedBytes +
      extra +
      reserveOf(limits) * (work === "events" ? 0.5 : 1) +
      maintenanceOf(limits) >
    limits.databaseBytes
  )
    throw held("the database cannot fit another publication and its safety reserve");
}

/** Claim before acquisition. Recheck staged bytes, the decode and the publication under the same claim. */
export async function pollSpace(
  guard: StorageGuard,
  sql: postgres.Sql,
  feed: CatalogFeed,
  permit: WorkPermit,
) {
  const previous = (await qualifications(sql, [feed.id])).get(feed.id);
  const same =
    previous &&
    previous.execution === executionDigest(feed) &&
    previous.schedule === scheduleKey(feed) &&
    previous.generation === permit.generation &&
    previous.epoch === permit.approvalEpoch &&
    previous.role === permit.role;
  const sample = same ? previous.sample : undefined;
  const knownLarge = largeSource(feed) || !!previous;
  const previousBytes = knownLarge ? 0 : await largestPoll(sql, feed.id);
  const large = knownLarge || (previousBytes > 0 && isLarge(previousBytes, laneLayout()));
  if (same && !sample)
    throw new QualificationHeld(
      "held: storage qualification failed, expired or is running. Check costs, then pause and resume to retry",
    );
  const limits = large ? trialLimits(feed) : feed.acquisitionLimits;
  const reserved = large
    ? (sample?.bytes ?? trialLimits(feed).bytes)
    : Math.max(64 * 1024, previousBytes);
  let peak = workingSet(reserved, sample?.wal);
  const work = large ? "bulk" : workOf(feed);
  const db = await guard.admit(work, "database", peak.total);
  if (!db) throw held("a poll needs a storage reservation");
  let raw: Allocation | undefined;
  const release = async () => {
    await Promise.all([db.release(), raw?.release()]);
  };
  try {
    if (factsOf(feed).retention.acquisition === "disk")
      raw = await guard.admit("readings", "raw", reserved * 2);
    if (large) {
      if (!sample) await startTrial(sql, feed, permit);
      else
        await sql.begin(async (tx) => {
          const capacity = await currentLimits(tx);
          const growth = await checkBudgets(tx, feed, capacity, sample, permit.role);
          await checkSpace(tx, capacity, growth);
        });
    }
    const before = large ? await counters() : {};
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
        throw held("unexpected large payload needs storage qualification");
      }
      charged = Math.max(charged, seen + ahead);
      peak = workingSet(charged, sample?.wal);
      await db.resize(peak.total);
      await raw?.resize(charged * 2);
    };
    const checkTime = () => {
      if (large && limits && performance.now() - started >= limits.deadlineSec * 1000)
        throw held("poll exceeded its acquisition deadline");
    };
    let dispatches = 0;
    spent.storage = {
      dispatch() {
        checkTime();
        if (
          large &&
          limits &&
          (++dispatches > limits.requests || spent.receivedBytes >= limits.bytes)
        )
          throw held("poll exhausted its acquisition allowance");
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
          throw held("poll exceeded its acquisition allowance");
        await db.hold(tx);
        if (batchBytes !== undefined && batchBytes > peak.stageBytes)
          throw held("a sealed batch exceeds the reserved staging space");
        const extra =
          batchBytes === undefined ? 0 : await batchExcess(tx, permit, batchBytes, peak.walBytes);
        await checkSpace(tx, await currentLimits(tx), extra, work);
      },
      async finish(tx, terminal: AttemptTerminal, complete) {
        checkTime();
        const capacity = await currentLimits(tx);
        if (!large && capacity.databaseBytes === undefined) return;
        const [row] = await tx<
          { wal: string }[]
        >`SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),${spent.walFrom}::pg_lsn)::bigint AS wal`;
        const wal = Number(row?.wal);
        if (!Number.isSafeInteger(wal) || wal < 0) throw held("WAL measurement unavailable");
        const excess = Math.max(0, wal - peak.walBytes);
        await checkSpace(tx, capacity, excess, work);
        if (!large) return;
        const outputs = (terminal.inserted ?? 0) + (terminal.updated ?? 0);
        if (
          !complete ||
          (terminal.partitions?.failed ?? 0) > 0 ||
          !terminal.published ||
          !terminal.networkValidated ||
          terminal.outcome !== "changed" ||
          terminal.error !== null ||
          (terminal.rejected ?? 0) > 0 ||
          outputs === 0 ||
          spent.unmeasured ||
          spent.receivedBytes === 0
        ) {
          if (!sample) throw held("qualification requires a complete, measured publication");
          return;
        }
        const peakOutputs = Math.max(outputs, sample?.peakOutputs ?? 0);
        const growthBytes =
          sample && outputs <= sample.peakOutputs
            ? sample.growthBytes
            : Math.max(sample?.growthBytes ?? 0, await projectedHistory(tx, feed));
        const after = await counters();
        const cpuMs =
          before.us !== undefined && after.us !== undefined && after.us >= before.us
            ? Math.ceil((after.us - before.us) / 1000)
            : undefined;
        const reading: TrialSample = {
          growthBytes,
          peakOutputs,
          coldBytes: sample?.coldBytes ?? spent.receivedBytes,
          bytes: Math.max(sample?.bytes ?? 0, spent.receivedBytes),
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
        const growth = await checkBudgets(tx, feed, capacity, reading, permit.role);
        await checkSpace(tx, capacity, excess + growth);
        checkTime();
        const updated =
          await tx`UPDATE conditions.storage_qualification SET measured_at=clock_timestamp(),
          sample=${tx.json(reading as never)} WHERE source_id=${feed.id} AND generation=${permit.generation}
          AND epoch=${permit.approvalEpoch} AND schedule=${scheduleKey(feed)} AND execution=${executionDigest(feed)}
          AND role=${permit.role} AND (${!!sample} OR attempt_id=${permit.attemptId})`;
        if (updated.count !== 1) throw held("qualification changed during publication");
      },
    };
    return {
      limits,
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
    };
  } catch (err) {
    await release();
    throw err;
  }
}
