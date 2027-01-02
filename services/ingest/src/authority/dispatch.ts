import { setTimeout as sleep } from "node:timers/promises";
import { coreLog } from "@openconditions/core/server";
import type { DispatchGate, DispatchRequest } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { knownCommit } from "./known-commit.js";
import type { WorkAuthority } from "./lease.js";
import { notePause, pauseOfRequest, refusalPauseMs, storePauses } from "./pause.js";
import { holdPermit, rememberSettled, type WorkPermit, WorkSuperseded } from "./permit.js";
import { chargeDaily } from "./provider-account.js";
import { spentBy } from "./spent.js";

/** How long a request may lie between its reservation and the wire, and its end between there and here. */
const SEND_MARGIN_MS = 10_000;

/** A pause that is over this soon is waited for; a longer one ends the request. */
const SHORT_PAUSE_MS = 5_000;

const paceOf = (permit: WorkPermit) => (permit.publisher.perMinute === undefined ? 0 : 60_000);

/** The publisher asked for a pause that is not over: the request was not sent. */
class PublisherPaused extends Error {
  constructor(
    host: string,
    readonly waitMs: number,
  ) {
    super(
      `not asked: ${host} or its account is to be left alone for ${Math.ceil(waitMs / 1000)} s`,
    );
  }
}

/**
 * Reserves one request, immediately before it is sent, in a short transaction:
 * only while the exact attempt runs under the authority it was admitted with and
 * nobody it concerns asked for a pause. The reservation outlives both, since
 * neither's end recalls a request. Throws {@link WorkSuperseded} or
 * {@link PublisherPaused} when the request must not go out; no transaction is held while it does.
 */
async function reserve(
  sql: postgres.Sql,
  permit: WorkPermit,
  { host, timeoutMs }: DispatchRequest,
  { check, cellDay, reservedFor }: Reservation = {},
): Promise<number> {
  const { accounts } = permit.publisher;
  // A crash leaves no settlement. Protect both the latest possible start's
  // minute and any longer transport, including the delay before the send.
  const protectedMs = Math.max(timeoutMs, paceOf(permit)) + SEND_MARGIN_MS;
  let reserved: number | undefined;
  let started = 0;
  let wall = 0;
  try {
    const id = await knownCommit(sql, async (tx) => {
      await check?.(tx);
      await holdPermit(tx, permit, "share");
      const pauseMs = await pauseOfRequest(tx, { hosts: [host], accounts });
      if (pauseMs > 0) throw new PublisherPaused(host, pauseMs);
      // Start before the database starts the reservation. Its acknowledgement
      // can arrive late even if the transaction committed promptly.
      started = performance.now();
      wall = Date.now();
      await chargeDaily(tx, permit, SEND_MARGIN_MS, cellDay);
      await reservedFor?.(tx);
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO conditions.dispatch_reservation
          (source_id, scope, attempt_id, role, incarnation, generation, host, reserved_at, clear_at)
        VALUES (${permit.sourceId}, ${permit.scope}, ${permit.attemptId}, ${permit.role},
                ${permit.incarnation}, ${permit.generation}, ${host}, clock_timestamp(),
                clock_timestamp() + make_interval(secs => ${protectedMs / 1000}))
        RETURNING id`;
      reserved = Number(row?.id);
      return reserved;
    });
    // The request timer resumes after admission. Leave at least half the
    // margin for dispatch and cancellation, including across machine sleep.
    if (Math.max(performance.now() - started, Date.now() - wall) >= SEND_MARGIN_MS / 2) {
      throw new WorkSuperseded(permit, "its request reservation took too long");
    }
    return id;
  } catch (err) {
    // Whatever became of the row, the request is not sent.
    if (reserved !== undefined) rememberSettled(permit.sourceId, reserved);
    throw err;
  }
}

/**
 * Notes that a reserved request certainly ended, by its own id alone. Where its
 * publisher states a rate it stays for `paceMs`, for a process that takes over
 * from this one and does not know what was asked before.
 */
export async function settleDispatch(
  sql: postgres.Sql,
  reservation: number,
  paceMs = 0,
): Promise<void> {
  if (paceMs <= 0) {
    await sql`DELETE FROM conditions.dispatch_reservation WHERE id = ${reservation}`;
    return;
  }
  await sql`
    UPDATE conditions.dispatch_reservation SET
      settled_at = t.now, clear_at = t.now + make_interval(secs => ${paceMs / 1000})
      FROM (SELECT clock_timestamp() AS now) t
     WHERE id = ${reservation}`;
}

/** Additional authority of one request, checked in its transaction before taking the permit locks. */
export type DispatchCheck = (tx: postgres.TransactionSql) => Promise<void>;

interface Reservation {
  check?: DispatchCheck | undefined;
  /** Record an endpoint interval in the same commit as its first request. */
  reservedFor?: DispatchCheck | undefined;
  /** UTC day of this request's existing source debit, if it was prepaid. */
  cellDay?: string | null | undefined;
}

/** The gate of one piece of work, and the end of what it noted meanwhile. */
export interface WorkGate {
  gate: (request: DispatchRequest, options?: Reservation) => ReturnType<DispatchGate>;
  /** Settles once every confirmed end is stored, so work that follows does not wait for it. */
  drained(): Promise<void>;
}

/**
 * The gate every request of `permit`'s work passes: first pages and later ones,
 * redirect hops, token exchanges and retries alike. A refusal that asks for a pause
 * holds off whatever would ask the same host or by the same account, whoever
 * sends it. A request that is cut off before its answer began, by its deadline or a
 * cancellation, stays reserved until it can no longer be under way. `signal` is the
 * end of the work: after it nothing is reserved or waited for any more.
 */
export function workGate(
  authority: WorkAuthority,
  permit: WorkPermit,
  signal: AbortSignal = authority.signal,
): WorkGate {
  const { accounts } = permit.publisher;
  const sql = authority.store;
  const settling = new Set<Promise<void>>();
  const paceMs = paceOf(permit);
  const reserveNow = async (request: DispatchRequest, options?: Reservation) => {
    signal.throwIfAborted();
    if (!authority.assured) throw new WorkSuperseded(permit, "its role is in doubt");
    await storePauses(sql);
    return reserve(sql, permit, request, options);
  };
  const end = async (reservation: number) => {
    await storePauses(sql);
    await settleDispatch(sql, reservation, paceMs);
  };
  return {
    async gate(request, options) {
      // This also covers token and redirect traffic outside the body reader.
      const spent = spentBy(permit);
      spent.storage?.dispatch();
      const reservation = await reserveNow(request, options).catch(async (err: unknown) => {
        if (!(err instanceof PublisherPaused) || err.waitMs > SHORT_PAUSE_MS) throw err;
        await sleep(err.waitMs, undefined, { signal });
        return reserveNow(request, options);
      });
      if (!authority.assured || authority.signal.aborted) {
        rememberSettled(permit.sourceId, reservation);
        throw new WorkSuperseded(permit, "its role is in doubt");
      }
      spent.requests += 1;
      return (response, receivedBytes = 0) => {
        spent.receivedBytes += receivedBytes;
        const pauseMs = response ? refusalPauseMs(response) : 0;
        if (pauseMs > 0) notePause({ hosts: [request.host], accounts }, pauseMs);
        // Unsettled, it clears by its deadline: a failure here only makes another process wait.
        const noted = end(reservation).catch((err: unknown) => {
          coreLog.warn(`[ingest] ${permit.sourceId}: a request's end was not stored:`, err);
          if (paceMs === 0) rememberSettled(permit.sourceId, reservation);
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
