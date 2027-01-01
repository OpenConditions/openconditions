import { coreLog } from "@openconditions/core/server";
import type { DispatchGate } from "@openconditions/ingest-framework";
import { ATTEMPT_AUTHORIZED } from "@openconditions/storage";
import type postgres from "postgres";
import type { WorkAuthority } from "./lease.js";
import { rememberSettled, type WorkPermit, WorkSuperseded } from "./permit.js";
import { spentBy } from "./spent.js";

/** How long a request may lie between its reservation and the wire, and its end between there and here. */
const SEND_MARGIN_MS = 10_000;

/** A refusal asks for no longer a pause than this: a mistaken date must not end a feed. */
const MAX_PAUSE_MS = 24 * 3_600_000;

interface DispatchReservation {
  host: string;
  /** How long the request may take once sent, its body included. */
  timeoutMs: number;
}

/**
 * Reserves one request, immediately before it is sent, in one statement: only
 * while the exact attempt runs under the authority it was admitted with. The
 * reservation outlives both, since neither's end recalls a request. Throws
 * {@link WorkSuperseded} when the request must not go out; no transaction is
 * held while it does.
 */
async function assertDispatch(
  sql: postgres.Sql,
  permit: WorkPermit,
  { host, timeoutMs }: DispatchReservation,
): Promise<number> {
  // Locking the attempt puts this before or after the admission of a successor, never across it.
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO conditions.dispatch_reservation
      (source_id, scope, attempt_id, role, incarnation, generation, host, reserved_at, clear_at)
    SELECT a.source, a.scope, a.id, a.role, a.incarnation, a.generation, ${host},
           clock_timestamp(),
           clock_timestamp() + make_interval(secs => ${(timeoutMs + SEND_MARGIN_MS) / 1000})
      FROM conditions.source_poll_attempt a
     WHERE a.id = ${permit.attemptId} AND a.outcome = 'running'
       AND ${sql.unsafe(ATTEMPT_AUTHORIZED)}
       FOR SHARE OF a
    RETURNING id`;
  if (row === undefined) throw new WorkSuperseded(permit, "the request was not sent");
  return Number(row.id);
}

/**
 * Notes that a reserved request certainly ended, by its own id alone. Where the
 * publisher asks for a pause it stays for `pauseMs`, for a process that takes
 * over from this one.
 */
export async function settleDispatch(
  sql: postgres.Sql,
  reservation: number,
  pauseMs = 0,
): Promise<void> {
  if (pauseMs <= 0) {
    await sql`DELETE FROM conditions.dispatch_reservation WHERE id = ${reservation}`;
    return;
  }
  await sql`
    UPDATE conditions.dispatch_reservation SET
      settled_at = clock_timestamp(),
      clear_at = clock_timestamp()
                 + make_interval(secs => ${Math.min(pauseMs, MAX_PAUSE_MS) / 1000})
     WHERE id = ${reservation}`;
}

/** The pause a refusal asks for by its `Retry-After`, in milliseconds. */
function refusalPauseMs(response: Pick<Response, "status" | "headers">): number {
  if (response.status !== 429 && response.status !== 503) return 0;
  const header = response.headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const until = Date.parse(header);
  return Number.isNaN(until) ? 0 : Math.max(0, until - Date.now());
}

/** The gate of one piece of work, and the end of what it noted meanwhile. */
export interface WorkGate {
  gate: DispatchGate;
  /** Settles once every confirmed end is stored, so work that follows does not wait for it. */
  drained(): Promise<void>;
}

/**
 * The gate every request of `permit`'s work passes: first pages and later ones,
 * redirect hops, token exchanges and retries alike. `perMinute` is the
 * publisher's stated rate: this process paces itself by it, and one that takes
 * over has to leave the minute free. A request that is cut off before its answer
 * began, by its deadline or a cancellation, stays reserved until it can no longer
 * be under way.
 */
export function workGate(
  authority: WorkAuthority,
  permit: WorkPermit,
  options: { perMinute?: number | undefined } = {},
): WorkGate {
  const sql = authority.store;
  const settling = new Set<Promise<void>>();
  const paceMs = options.perMinute === undefined ? 0 : 60_000;
  return {
    async gate(request) {
      authority.signal.throwIfAborted();
      if (!authority.assured) throw new WorkSuperseded(permit, "its role is in doubt");
      const reservation = await assertDispatch(sql, permit, request);
      const spent = spentBy(permit);
      spent.requests += 1;
      return (response, receivedBytes) => {
        if (receivedBytes !== undefined) spent.receivedBytes += receivedBytes;
        else if (response !== undefined) spent.unmeasured = true;
        const pauseMs = Math.max(paceMs, response ? refusalPauseMs(response) : 0);
        // Unsettled, it clears by its deadline: a failure here only makes another process wait.
        const noted = settleDispatch(sql, reservation, pauseMs).catch((err: unknown) => {
          coreLog.warn(`[ingest] ${permit.sourceId}: a request's end was not stored:`, err);
          if (pauseMs <= 0) rememberSettled(permit.sourceId, reservation);
        });
        settling.add(noted);
        void noted.finally(() => settling.delete(noted));
      };
    },
    async drained() {
      while (settling.size > 0) await Promise.all(settling);
    },
  };
}
