import {
  type ProviderAccounts,
  type ProviderBalance,
  ProviderBudgetSpent,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { countFromNow } from "./pause.js";

/**
 * The accounts of the publishers whose budget or refusal has to outlive the
 * process, one row each. The database's clock opens the windows, so every
 * process of a deployment spends from the same one.
 */
export function storedAccounts(sql: postgres.Sql): ProviderAccounts {
  return (key) => ({
    async read(): Promise<ProviderBalance> {
      await countFromNow(sql, [key]);
      const [row] = await sql<
        { not_before: Date | null; failures: number; requests: number; bytes: string }[]
      >`SELECT not_before, failures, requests, bytes FROM conditions.provider_account
         WHERE key = ${key}`;
      return {
        notBefore: row?.not_before?.getTime() ?? 0,
        failures: row?.failures ?? 0,
        requests: row?.requests ?? 0,
        bytes: Number(row?.bytes ?? 0),
      };
    },
    async charge({ windowMs, requests, bytes: most }, bytes) {
      await countFromNow(sql, [key]);
      const over = sql`(a.opened_at + make_interval(secs => ${windowMs / 1000}) <= clock_timestamp())`;
      const [charged] =
        bytes > most || requests < 1
          ? []
          : await sql`
        INSERT INTO conditions.provider_account AS a (key, opened_at, requests, bytes)
        VALUES (${key}, clock_timestamp(), 1, ${bytes})
        ON CONFLICT (key) DO UPDATE SET
          opened_at = CASE WHEN ${over} THEN excluded.opened_at ELSE a.opened_at END,
          requests = CASE WHEN ${over} THEN 1 ELSE a.requests + 1 END,
          bytes = CASE WHEN ${over} THEN excluded.bytes ELSE a.bytes + excluded.bytes END
        WHERE ${over} OR (a.requests < ${requests} AND a.bytes + ${bytes} <= ${most})
        RETURNING 1`;
      if (charged === undefined) throw new ProviderBudgetSpent("request or byte budget exceeded");
    },
    async refund(bytes) {
      await sql`UPDATE conditions.provider_account SET bytes = greatest(0, bytes - ${bytes})
                 WHERE key = ${key}`;
    },
    async pause(notBefore, failures) {
      const until = notBefore > 0 ? new Date(notBefore) : null;
      await countFromNow(sql, [key]);
      await sql`
        INSERT INTO conditions.provider_account (key, opened_at, not_before, failures)
        VALUES (${key}, clock_timestamp(), ${until}, ${failures})
        ON CONFLICT (key) DO UPDATE SET not_before = excluded.not_before,
                                        failures = excluded.failures`;
    },
  });
}
