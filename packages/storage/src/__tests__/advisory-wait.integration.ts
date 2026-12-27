import type postgres from "postgres";
import { expect } from "vitest";

/** Verify that a writer actually queues behind the advisory lock held by this session. */
export async function expectAdvisoryWait(holder: postgres.ReservedSql) {
  await expect
    .poll(
      async () =>
        (
          await holder`SELECT 1 FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`
        ).length,
      { timeout: 5000 },
    )
    .toBe(1);
}
