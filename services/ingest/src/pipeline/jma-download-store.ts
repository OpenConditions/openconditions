import { setTimeout as sleep } from "node:timers/promises";
import { coreLog } from "@openconditions/core/server";
import { RAW_FORBIDDEN } from "@openconditions/storage";
import type postgres from "postgres";
import { permitHolds, type WorkPermit, WorkSuperseded } from "../authority/permit.js";
import { JMA_DAILY_BYTES, type JmaDownload, type JmaDownloadStore } from "./jma-answers.js";

const MAX_ENTRIES = 25_000;
/** How many days' receipts are kept of an address. */
const RECEIPTS_KEPT = 8;

const urlLock = (url: string) => `jma-download:${url}`;
const CAPACITY_LOCK = "jma-cache-capacity";
/** How long another worker's round of downloads is waited for, and how often it is looked for. */
const LOCK_WAIT_MS = 60_000;
const LOCK_LOOK_MS = 100;

/**
 * Takes a lock of the session. It is tried again and again instead of waited for
 * in the database, where the end of the poll could not reach the wait.
 */
async function lock(session: postgres.ReservedSql, key: string, signal?: AbortSignal) {
  const until = performance.now() + LOCK_WAIT_MS;
  for (;;) {
    signal?.throwIfAborted();
    const [row] = await session<{ held: boolean }[]>`
      SELECT pg_try_advisory_lock(hashtextextended(${key}, 0)) AS held`;
    if (row?.held === true) return;
    if (performance.now() >= until) throw new Error(`JMA: another worker keeps ${key}`);
    await sleep(LOCK_LOOK_MS, undefined, { signal });
  }
}

/**
 * Gives a session back to its pool without any lock of ours. All of them go in one
 * statement, whichever were taken. Where even that fails, the session itself
 * is ended and its locks with it: on a connection that goes on, they would
 * keep every worker from these documents until the process stops.
 */
async function giveBack(session: postgres.ReservedSql): Promise<void> {
  try {
    await session`SELECT pg_advisory_unlock_all()`;
  } catch (err) {
    coreLog.warn("[ingest] JMA: a session did not let go of its locks and is ended:", err);
    // It never answers: its own connection is the one that closes.
    await session`SELECT pg_terminate_backend(pg_backend_pid())`.catch(() => {});
  } finally {
    session.release();
  }
}

/**
 * One database and one egress key must cover every worker sharing the
 * provider-visible IP. What a poll downloaded is kept only while `permit` holds
 * and its source may keep files; what it cost is counted either way.
 *
 * Session locks serialize each URL across workers without keeping a
 * transaction open. The same reserved connection commits a charge before any
 * network I/O, so one connection is enough. Those of a round are taken together
 * and in the order of their URLs, and let go of before the next round, so no two
 * polls wait for each other. `signal` ends the wait for another worker.
 */
export function jmaDownloadStore(
  sql: postgres.Sql,
  permit: WorkPermit,
  signal?: AbortSignal,
): JmaDownloadStore {
  let session: postgres.ReservedSql | undefined;
  const held = new Set<string>();
  const connection = async () => {
    session ??= await sql.reserve();
    return session;
  };
  const take = async (url: string) => {
    const own = await connection();
    if (!held.has(url)) {
      await lock(own, urlLock(url), signal);
      held.add(url);
    }
    return own;
  };
  return {
    async claim(urls) {
      for (const url of [...new Set(urls)].sort()) await take(url);
    },
    async hold(url) {
      const own = await take(url);
      const [row] = await own<{ value: JmaDownload }[]>`
        SELECT value FROM conditions.jma_download WHERE url = ${url}`;
      return row?.value;
    },
    async save(url, value) {
      const own = await connection();
      await lock(own, CAPACITY_LOCK, signal);
      try {
        const [count] = await own<{ n: number }[]>`
          SELECT count(*)::int AS n FROM conditions.jma_download WHERE url <> ${url}`;
        // Retention may have removed the initially held row during reservation.
        if ((count?.n ?? 0) >= MAX_ENTRIES)
          throw new Error("JMA: download-cache entry ceiling; retaining last good state");
        const kept = await own`
          INSERT INTO conditions.jma_download (url, source_id, value)
          SELECT ${url}, ${permit.sourceId}, ${own.json(value as unknown as postgres.JSONValue)}
           WHERE ${permitHolds(own, permit)}
             AND NOT EXISTS (SELECT 1 FROM conditions.source s
                              WHERE s.id = ${permit.sourceId} AND ${own.unsafe(RAW_FORBIDDEN)})
          ON CONFLICT (url) DO UPDATE SET source_id = EXCLUDED.source_id, value = EXCLUDED.value`;
        if (kept.count === 0) throw new WorkSuperseded(permit, "its download was not kept");
      } finally {
        await own`SELECT pg_advisory_unlock(hashtextextended(${CAPACITY_LOCK}, 0))`;
      }
    },
    async release() {
      const own = session;
      if (own === undefined) return;
      session = undefined;
      held.clear();
      await giveBack(own);
    },
    async reserve(egress, at, cap) {
      const own = await connection();
      // By the database's day: workers that share the address share its clock as well.
      const [today] = await own<{ day: string }[]>`
        SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`;
      if (today === undefined) throw new Error("JMA: the database has no clock");
      const { day } = today;
      // Old uncertainty consumes its original UTC day only. Never refund it into
      // today's allowance. Retain the last daily receipts, counted and not by their
      // age, so that a clock set ahead deletes none of today's, and 45 days of bodies.
      const floor = at - 45 * 86_400_000;
      await own`DELETE FROM conditions.jma_download WHERE (value->>'checkedAt')::bigint < ${floor}`;
      await own`
        DELETE FROM conditions.jma_budget b
         WHERE (SELECT count(*) FROM conditions.jma_budget l
                 WHERE l.egress = b.egress AND l.day > b.day) >= ${RECEIPTS_KEPT}`;
      await own`INSERT INTO conditions.jma_budget (egress, day) VALUES (${egress}, ${day}) ON CONFLICT DO NOTHING`;
      const rows = await own`UPDATE conditions.jma_budget SET reserved = reserved + ${cap}
        WHERE egress = ${egress} AND day = ${day} AND used + reserved + ${cap} <= ${JMA_DAILY_BYTES}
        RETURNING egress`;
      if (!rows.length)
        throw new Error(
          "JMA: daily budget unavailable (received bytes plus outstanding reservations)",
        );
      return day;
    },
    async settle(egress, day, cap, received) {
      const own = await connection();
      await own`UPDATE conditions.jma_budget SET reserved = reserved - ${cap}, used = used + ${received}
        WHERE egress = ${egress} AND day = ${day}`;
    },
  };
}
