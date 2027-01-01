import {
  expireSubscriptions,
  pruneClosedGrants,
  pruneNonces,
  reclaimReceived,
  reconcileGrants,
} from "@openconditions/federation";
import type postgres from "postgres";

/** Without a trusted exchange no peer's data may remain in service. No network or signing key needed. */
export async function disableExchange(sql: postgres.Sql, now: string) {
  await reconcileGrants(sql, new Map(), [], now);
  await sql`UPDATE conditions.federation_grant SET closed_at=${now}, closed_reason='denied' WHERE closed_at IS NULL`;
  await pruneClosedGrants(sql, now);
  await expireSubscriptions(sql, now);
  await pruneNonces(sql, now);
  await reclaimReceived(sql, { now, historyBudgetMs: 1000 });
}
