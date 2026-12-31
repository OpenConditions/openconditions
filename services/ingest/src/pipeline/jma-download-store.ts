import type postgres from "postgres";
import { permitHolds, type WorkPermit, WorkSuperseded } from "../authority/permit.js";
import { JMA_DAILY_BYTES, type JmaDownload, type JmaDownloadStore } from "./jma-acquisition.js";

// Session locks serialize each URL across workers without keeping a transaction
// open. The same reserved connection can commit a charge before any network I/O.
async function withLock<T>(
  session: postgres.ReservedSql,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  await session`SELECT pg_advisory_lock(hashtextextended(${key}, 0))`;
  try {
    return await work();
  } finally {
    await session`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`;
  }
}

/**
 * One database and one egress key must cover every worker sharing the
 * provider-visible IP. What a poll downloaded is kept only while `permit` holds;
 * what it cost is counted either way.
 */
export function jmaDownloadStore(sql: postgres.Sql, permit?: WorkPermit): JmaDownloadStore {
  return {
    ...charges(sql),
    async withUrl(url, action) {
      const session = await sql.reserve();
      try {
        return await withLock(session, `jma-download:${url}`, async () => {
          const [held] = await session<
            { value: JmaDownload }[]
          >`SELECT value FROM conditions.jma_download WHERE url = ${url}`;
          const save = (value: JmaDownload) =>
            withLock(session, "jma-cache-capacity", async () => {
              const [countRow] = await session<
                { count: number }[]
              >`SELECT count(*)::int AS count FROM conditions.jma_download WHERE url <> ${url}`;
              // Retention may have removed the initially held row during reservation.
              if ((countRow?.count ?? 0) >= 25000)
                throw new Error("JMA: download-cache entry ceiling; retaining last good state");
              const kept = await session`INSERT INTO conditions.jma_download (url, value)
                SELECT ${url}, ${session.json(value as unknown as postgres.JSONValue)}
                 WHERE ${permit === undefined ? session`TRUE` : permitHolds(session, permit)}
              ON CONFLICT (url) DO UPDATE SET value = EXCLUDED.value`;
              if (permit !== undefined && kept.count === 0) {
                throw new WorkSuperseded(permit, "its download was not kept");
              }
            });
          return action(held?.value, save, charges(session));
        });
      } finally {
        session.release();
      }
    },
  };
}

function charges(
  sql: postgres.Sql | postgres.ReservedSql,
): Pick<JmaDownloadStore, "reserve" | "settle"> {
  return {
    async reserve(egress, day, cap) {
      // Old uncertainty consumes its original UTC day only. Never refund it into
      // today's allowance. Retain eight daily receipts and 45 days of bodies.
      const floor = Date.parse(`${day}T00:00:00Z`) - 45 * 86_400_000;
      await sql`DELETE FROM conditions.jma_download WHERE (value->>'checkedAt')::bigint < ${floor}`;
      const budgetFloor = new Date(Date.parse(`${day}T00:00:00Z`) - 8 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      await sql`DELETE FROM conditions.jma_budget WHERE day < ${budgetFloor}`;
      await sql`INSERT INTO conditions.jma_budget (egress, day) VALUES (${egress}, ${day}) ON CONFLICT DO NOTHING`;
      const rows = await sql`UPDATE conditions.jma_budget SET reserved = reserved + ${cap}
        WHERE egress = ${egress} AND day = ${day} AND used + reserved + ${cap} <= ${JMA_DAILY_BYTES}
        RETURNING egress`;
      if (!rows.length)
        throw new Error(
          "JMA: daily budget unavailable (received bytes plus outstanding reservations)",
        );
    },
    async settle(egress, day, cap, received) {
      await sql`UPDATE conditions.jma_budget SET reserved = reserved - ${cap}, used = used + ${received}
        WHERE egress = ${egress} AND day = ${day}`;
    },
  };
}
