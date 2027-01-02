import { acceptSource } from "@openconditions/test-database";
import type postgres from "postgres";

/** A source whose last accepted success finished at `at`, for a suite that polls nothing. Test-only. */
export const succeededAt = (
  sql: postgres.Sql,
  source: string,
  at: string | Date,
  { cadenceSec = 300, freshnessWindowSec = 900 } = {},
) => acceptSource(sql, source, at, { cadenceSec, windowSec: freshnessWindowSec });
