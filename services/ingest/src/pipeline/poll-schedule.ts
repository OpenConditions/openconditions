import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { requestDigest } from "../acquisition/execution.js";
import { dataRoles, type RoleState, type RunDeps } from "./run-types.js";

// Publisher intervals belong to the requests. A worker, schedule or reader
// change carries them over, including when there are no bytes we may keep.
const key = (feed: CatalogFeed, role: string) => `poll ${requestDigest(feed)} ${role}`;

/** Read the last starts under the admission lock, after earlier attempts have been fenced. */
export async function lastRequests(tx: postgres.TransactionSql, feed: CatalogFeed, at: string) {
  const keys = new Map(dataRoles(feed).map((role) => [key(feed, role), role]));
  const rows = await tx<{ key: string; opened_at: Date }[]>`
    SELECT key, opened_at FROM conditions.provider_account WHERE key = ANY(${[...keys.keys()]}::text[])`;
  const requested: Record<string, number> = {};
  const now = Date.parse(at);
  for (const row of rows) {
    const start = row.opened_at.getTime();
    if (start > now) {
      // As for local answers, count a start before a clock setback from now on.
      await tx`UPDATE conditions.provider_account SET opened_at = ${at} WHERE key = ${row.key}`;
    }
    const role = keys.get(row.key);
    if (role !== undefined) requested[role] = Math.min(start, now);
  }
  return requested;
}

/**
 * Start an endpoint's interval with its first reservation, even if the
 * process dies before it knows the outcome. Retries, pages and redirects
 * belong to this same poll. A role we never reached spends no interval.
 */
export function scheduledRequests(
  deps: RunDeps,
  feed: CatalogFeed,
  roles: readonly string[],
): RunDeps {
  const work = deps.egress;
  if (!deps.scheduled || !work) return deps;
  const keys = roles.map((role) => key(feed, role));
  let started = false;
  let first: string | undefined;
  const reservedFor = async (tx: postgres.TransactionSql) => {
    // Admission may have waited, or an earlier endpoint taken a long time.
    // Count from this request, not from the timer that started the poll.
    first ??= deps.now();
    await tx`
      INSERT INTO conditions.provider_account AS a (key, opened_at)
      SELECT k, ${first}::timestamptz FROM unnest(${keys}::text[]) k
      ON CONFLICT (key) DO UPDATE SET opened_at = excluded.opened_at
      WHERE a.opened_at <> excluded.opened_at`;
  };
  return {
    ...deps,
    egress: {
      signal: work.signal,
      async gate(request) {
        if (started) return work.gate(request);
        const settle = await work.gate(request, { reservedFor });
        started = true;
        if (deps.roles && first !== undefined) {
          deps.roles.requestedAt ??= {};
          for (const role of roles) deps.roles.requestedAt[role] = Date.parse(first);
        }
        return settle;
      },
    },
  };
}

/**
 * A worker can return with a parked or disk-backed answer while another
 * worker has since polled that role. Do not join the old answer to new live
 * data. A failed request this worker saw may still use its usual stand-in.
 */
export function discardReplaced(roles: RoleState, requested: Record<string, number>): void {
  for (const [role, start] of Object.entries(requested)) {
    if ((roles.requestedAt?.[role] ?? roles.lastFetchedAt[role]) === start) continue;
    delete roles.payloads[role];
    delete roles.urls[role];
    delete roles.answers[role];
    delete roles.items[role];
    delete roles.incomplete[role];
    delete roles.unaccepted[role];
    delete roles.lastFetchedAt[role];
    delete roles.statusIndex;
    delete roles.statusIndexWhole;
  }
}
