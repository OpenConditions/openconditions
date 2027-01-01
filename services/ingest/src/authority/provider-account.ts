import {
  type ProviderAccounts,
  type ProviderBalance,
  ProviderBudgetSpent,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { countFromNow } from "./pause.js";
import type { WorkPermit } from "./permit.js";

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

/**
 * Debit every applicable UTC allowance in the dispatch transaction. A cell
 * already paid its source in the claim or the page gate. Its shared accounts
 * still pay here. A send with no known outcome stays charged.
 */
export async function chargeDaily(
  tx: postgres.TransactionSql,
  { sourceId, publisher, purpose }: WorkPermit,
  marginMs: number,
  cellDay?: string | null,
): Promise<void> {
  const { perDay, dailyByAccount, accounts } = publisher;
  if (perDay === undefined && !dailyByAccount) return;
  const charges = new Map<string, number>();
  if (perDay !== undefined) {
    if (purpose === "cell") await checkCellDay(tx, sourceId, perDay, marginMs, cellDay);
    else charges.set(`daily source ${sourceId}`, perDay);
  }
  for (const account of accounts) {
    const limit = dailyByAccount?.[account] ?? perDay;
    if (limit !== undefined) charges.set(`daily account ${account}`, limit);
  }
  if (!charges.size) return;
  // All keys take locks in one order. Refuse a clock rollback into an earlier
  // day and leave the last send margin before midnight free of new requests.
  const day = tx`date_trunc('day', statement_timestamp(), 'UTC')`;
  const charged = await tx<{ key: string; requests: number }[]>`
    INSERT INTO conditions.provider_account AS a (key, opened_at, requests)
    SELECT key, ${day}, 1 FROM unnest(${[...charges.keys()]}::text[]) AS budget(key)
     WHERE statement_timestamp() + make_interval(secs => ${marginMs / 1000}) < ${day} + interval '24 hours'
     ORDER BY key
    ON CONFLICT (key) DO UPDATE SET opened_at = excluded.opened_at,
      requests = CASE WHEN a.opened_at < excluded.opened_at THEN 1 ELSE a.requests + 1 END
    WHERE a.opened_at <= excluded.opened_at
    RETURNING key, requests`;
  // A refusal rolls back the complete reservation, including all its debits.
  if (
    charged.length !== charges.size ||
    charged.some(({ key, requests }) => requests > (charges.get(key) ?? 0))
  ) {
    throw new ProviderBudgetSpent(
      "publisher daily request limit reached or the UTC day is changing",
    );
  }
}

/** A cell can wait after its claim or between pages. Move exactly the prepaid
 * request if the day changed, atomically with the reservation and account charges. */
async function checkCellDay(
  tx: postgres.TransactionSql,
  source: string,
  limit: number,
  marginMs: number,
  paid: string | null | undefined,
) {
  const [window] = await tx<{ day: string }[]>`
    SELECT to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD') AS day
     WHERE statement_timestamp() + make_interval(secs => ${marginMs / 1000})
         < date_trunc('day',statement_timestamp(),'UTC') + interval '24 hours'`;
  if (!paid || !window)
    throw new ProviderBudgetSpent("no daily cell debit or the UTC day is changing");
  if (window.day === paid) return;
  const [moved] = await tx`
    UPDATE conditions.on_demand_quota SET days = days || jsonb_build_object(
       ${paid}::text, (days->>${paid}::text)::int - 1,
       ${window.day}::text, COALESCE((days->>${window.day}::text)::int,0) + 1)
     WHERE source_id=${source} AND (days->>${paid}::text)::int > 0
       AND COALESCE((days->>${window.day}::text)::int,0)<${limit}
    RETURNING 1`;
  if (!moved) throw new ProviderBudgetSpent("publisher daily cell request limit reached");
}
