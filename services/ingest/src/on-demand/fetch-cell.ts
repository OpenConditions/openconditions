import { coreLog } from "@openconditions/core/server";
import type {
  CatalogFeed,
  Cell,
  CredentialValues,
  DispatchGate,
  ImpersonationOptions,
  LookupFn,
  RecordDraft,
} from "@openconditions/ingest-framework";
import { FRAMEWORK_VERSION, fetchEndpoint, NO_CREDENTIALS } from "@openconditions/ingest-framework";
import type { Registry } from "@openconditions/model";
import { openSourcePublication, writeSnapshotIn } from "@openconditions/storage";
import type postgres from "postgres";
import { executionDigest } from "../acquisition/execution.js";
import { assertPermitted } from "../acquisition/permit.js";
import { workGate } from "../authority/dispatch.js";
import type { WorkAuthority } from "../authority/lease.js";
import {
  admitWorkIn,
  closeSuperseded,
  guardEffects,
  NOTHING_PUBLISHED,
  type WorkPermit,
  WorkSuperseded,
} from "../authority/permit.js";
import type { CredentialSource } from "../credentials/source.js";
import { domainOf, slotOf } from "../domains.js";
import { feedErrorMessage } from "../feed-error.js";
import { interpretWith } from "../importers/auxiliary.js";
import { decode } from "../importers/decode.js";
import { importers as sharedImporters } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";
import { endpointUrls, plainPayloads } from "../pipeline/facts.js";
import { logRejections, stampAttribution } from "../pipeline/publish.js";
import { dataRoles, guardedFeedFetch } from "../pipeline/run.js";
import { upsertSourceStatus } from "../pipeline/source-status.js";
import type { SearchBudget } from "./budget.js";
import { Gate } from "./gate.js";
import { type CellAnswer, cellState, markFailed, markFresh, readLedger } from "./ledger.js";
import { requestsPerCell, takeCellTokens } from "./limits.js";

type Rec = Record<string, unknown>;

/** What a cell fetch needs besides the database. */
export interface FetchCellDeps {
  /** undici's fetch in production: the egress guard pins its sockets. */
  fetch: typeof fetch;
  now: () => Date;
  registry: Registry;
  instanceId: string;
  /** The role the cells are fetched under; a process without it fetches none. */
  authority: WorkAuthority;
  /** Where a cell's fetch reads its source's credentials once it is admitted. */
  credentialSource?: CredentialSource;
  /** Overrides the DNS resolver of the egress guard; tests only. */
  lookup?: LookupFn;
  /** Replaces the impersonating client of an `impersonate` endpoint; tests only. */
  impersonation?: ImpersonationOptions;
  /** What decodes the answers; defaults to the process's own runner. */
  importers?: ImporterRunner;
  /**
   * The turns cell fetches take at the database, fewer than its connections, so
   * that a read of what is stored never waits for all of them; absent, unbounded.
   */
  databaseTurns?: Gate;
  /** Why no cell may be fetched now, for want of room; absent, one always may. */
  held?: () => string | undefined;
}

/**
 * How a cell read ended: with what is stored for it now ({@link CellAnswer}, by
 * this fetch or another's), or without: the fetch `failed` (or failed recently and
 * backs off), the quota of the source, the caller or the instance left no request
 * (`limited`), or the read's own budget none for this cell (`over_budget`), other work of the cell is under way elsewhere (`busy`), or this
 * process may not ask the publisher at all (`unavailable`).
 */
export type CellOutcome =
  CellAnswer | "failed" | "limited" | "over_budget" | "busy" | "unavailable";

/** Cells of one source, and of all sources, fetched at once in this process. */
const FETCHES_PER_SOURCE = 2;
const FETCHES_AT_ONCE = 8;

/** Cells wanted at once in this process; a read past that is answered from storage. */
const MAX_WANTED = 256;

/** How long a source whose quota refused a cell is taken to refuse the next without asking. */
const REFUSED_FOR_MS = 1000;

const everySource = new Gate(FETCHES_AT_ONCE);
/** A source's turns: its fetches, and its claims one by one, so its quota goes to the first asked for. */
const bySource = new Map<string, { fetches: Gate; claims: Gate }>();
const turnsOf = (sourceId: string) => {
  const known = bySource.get(sourceId);
  if (known) return known;
  const turns = { fetches: new Gate(FETCHES_PER_SOURCE), claims: new Gate(1) };
  bySource.set(sourceId, turns);
  return turns;
};

/** No read is left that wants the cell, and nothing was sent for it yet. */
class NoReaderLeft extends Error {}

/** A cell's fetch as the reads that want it share it. */
interface Flight {
  outcome: Promise<CellOutcome>;
  readers: number;
  /** Set once its first request may be on its way: it then runs to its end, readers or not. */
  sent: boolean;
  unwanted: AbortController;
}

/** The cell fetches wanted in this process, by source, how it is read, and cell. */
const flights = new Map<string, Flight>();

/** When each source's quota last refused a cell, by the caller's clock. */
const refusedAt = new Map<string, number>();

const wasRefused = (sourceId: string, now: Date): boolean => {
  const at = refusedAt.get(sourceId);
  return at !== undefined && Math.abs(now.getTime() - at) < REFUSED_FOR_MS;
};

const NEVER = new AbortController().signal;

/** Runs a transaction of a cell in its turn at the database. */
const atDatabase = <T>({ databaseTurns }: FetchCellDeps, work: () => Promise<T>): Promise<T> =>
  // Without a signal a turn always comes, so there is always an answer.
  databaseTurns === undefined ? work() : (databaseTurns.run(NEVER, work) as Promise<T>);

/** One read's interest in a cell. */
export interface CellInterest {
  outcome: Promise<CellOutcome>;
  /** When asking again may help, where that is known. */
  waitSec?: number;
  /** The read waits no longer. A cell nobody waits for is not fetched if it was not begun. */
  leave: () => void;
}

/**
 * Wants one cell of an on-demand source brought up to date, sharing the fetch
 * under way for it. A source this instance has not approved is refused before
 * its ledger or quota is read. The fetch waits its turn, a few of a source and of all
 * sources at a time; then one short transaction admits it (`admitWorkIn`), looks
 * at the cell once more and takes its requests from the source's quota: a cell
 * that is refused there, or that no read wants any more by then, leaves no trace.
 * Otherwise every data endpoint is fetched for the cell, holding no database
 * connection, through the poll's guarded, authorized fetch, and parsed with no
 * reference data; the drafts are stamped with the catalogue's rights,
 * `accessMode: "on_demand"` and an expiry `ttlSec` after the fetch, and
 * written as a partial snapshot (nothing else of the source is withdrawn) in
 * one transaction under the source's lock with the ledger and the source's
 * status, which commits only while the fetch has its authority. A failed fetch,
 * parse or write keeps the stored rows, marks the cell failed with a backoff
 * and records the failure on the source's status; it is logged, never thrown.
 */
export function wantCell(
  sql: postgres.Sql,
  feed: CatalogFeed,
  cell: Cell,
  deps: FetchCellDeps,
  budget: SearchBudget,
): CellInterest {
  assertPermitted(feed);
  // The same cell read another way is other work, whoever wants it.
  const key = `${feed.id}|${executionDigest(feed)}|${cell.id}`;
  let flight = flights.get(key);
  if (flight === undefined) {
    if (!deps.authority.assured || deps.held?.() !== undefined) return settled("unavailable");
    // What is known to be refused costs nobody anything.
    if (flights.size >= MAX_WANTED || wasRefused(feed.id, deps.now())) return settled("limited");
    const refused = budget.take(requestsPerCell(feed));
    if (refused?.by === "read") return settled("over_budget");
    if (refused !== undefined) return { ...settled("limited"), waitSec: refused.waitSec };
    const started: Flight = {
      outcome: Promise.resolve("busy"),
      readers: 0,
      sent: false,
      unwanted: new AbortController(),
    };
    started.outcome = fetchInTurn(sql, feed, cell, deps, budget, started).finally(() => {
      flights.delete(key);
      if (!started.sent) budget.giveBack(requestsPerCell(feed));
    });
    flights.set(key, started);
    flight = started;
  }
  const joined = flight;
  joined.readers += 1;
  let left = false;
  return {
    outcome: joined.outcome,
    leave() {
      if (left) return;
      left = true;
      joined.readers -= 1;
      if (joined.readers === 0 && !joined.sent) joined.unwanted.abort(new NoReaderLeft());
    },
  };
}

const settled = (outcome: CellOutcome): CellInterest => ({
  outcome: Promise.resolve(outcome),
  leave: () => {},
});

async function fetchInTurn(
  sql: postgres.Sql,
  feed: CatalogFeed,
  cell: Cell,
  deps: FetchCellDeps,
  budget: SearchBudget,
  flight: Flight,
): Promise<CellOutcome> {
  const { signal } = flight.unwanted;
  const { fetches, claims } = turnsOf(feed.id);
  const outcome = await fetches.run(signal, () =>
    everySource.run(signal, async () => {
      const now = deps.now();
      const claimed = await claims.run(signal, () =>
        atDatabase(deps, () => claimCell(sql, feed, cell, deps.authority, now)),
      );
      if (claimed === undefined) return undefined;
      if (!("permit" in claimed)) return claimed.outcome;
      return fetchAndWrite(sql, feed, cell, deps, now, claimed.permit, budget, flight);
    }),
  );
  return outcome ?? "busy";
}

/** Rolls a claim back with what it found instead. */
class NotClaimed extends Error {
  constructor(readonly outcome: CellOutcome) {
    super(outcome);
  }
}

/**
 * Admits the fetch of a cell and charges the source's quota for it, in one
 * short transaction. Nothing of a cell that is refused is stored, neither a row
 * for it nor a charge.
 */
async function claimCell(
  sql: postgres.Sql,
  feed: CatalogFeed,
  cell: Cell,
  authority: WorkAuthority,
  now: Date,
): Promise<{ permit: WorkPermit } | { outcome: CellOutcome }> {
  if (!authority.assured) return { outcome: "unavailable" };
  if (wasRefused(feed.id, now)) return { outcome: "limited" };
  try {
    return (await sql.begin(async (tx) => {
      const admission = await admitWorkIn(
        tx,
        authority.owner,
        { feed, purpose: "cell", scope: `cell:${cell.id}`, at: now.toISOString() },
        { build: FRAMEWORK_VERSION },
      );
      if ("refused" in admission) {
        const { reason } = admission.refused;
        return { outcome: reason === "busy" || reason === "outstanding" ? "busy" : "unavailable" };
      }
      // Another process may have answered it, or failed to, while this one waited its turn.
      const entry = (await readLedger(tx, feed.id, [cell.id])).get(cell.id);
      const state = cellState(entry, now);
      if (state === "fresh" && entry?.answer) throw new NotClaimed(entry.answer);
      if (state === "backoff") throw new NotClaimed("failed");
      if (!(await takeCellTokens(tx, feed, now))) throw new NotClaimed("limited");
      return admission;
    })) as { permit: WorkPermit } | { outcome: CellOutcome };
  } catch (err) {
    if (!(err instanceof NotClaimed)) throw err;
    if (err.outcome === "limited") refusedAt.set(feed.id, now.getTime());
    return { outcome: err.outcome };
  }
}

/** A draft as an on-demand answer: stamped with the catalogue's rights, the access mode and its expiry. */
function onDemandDraft(draft: RecordDraft, feed: CatalogFeed, expiresAt: string): RecordDraft {
  const stamped = stampAttribution(draft, feed) as Rec;
  return {
    ...stamped,
    provenance: { ...(stamped["provenance"] as Rec), accessMode: "on_demand" },
    freshness: { ...(stamped["freshness"] as Rec), expiresAt },
  };
}

/** The source's quota, or the read's budget, left no request for the rest of a cell. */
class QuotaExhausted extends Error {}

/**
 * The gate of a cell's requests. Its claim paid for the first request of each
 * endpoint; every one beyond, a later page, a retry, an alternative or a
 * redirect, is paid for as it is sent, by the source's quota and the read's budget
 * alike, and ends the cell when either is spent.
 */
function meteredGate(
  sql: postgres.Sql,
  feed: CatalogFeed,
  deps: FetchCellDeps,
  budget: SearchBudget,
  flight: Flight,
  gate: DispatchGate,
): DispatchGate {
  let paid = requestsPerCell(feed);
  return async (request) => {
    if (!flight.sent) flight.unwanted.signal.throwIfAborted();
    if (paid > 0) paid -= 1;
    else if (budget.take(1) !== undefined || !(await takeCellTokens(sql, feed, deps.now(), 1))) {
      throw new QuotaExhausted("the request limit of the source or the read is spent");
    }
    flight.sent = true;
    return gate(request);
  };
}

/** Fetches and writes a cell under `permit`. */
async function fetchAndWrite(
  sql: postgres.Sql,
  feed: CatalogFeed,
  cell: Cell,
  deps: FetchCellDeps,
  now: Date,
  permit: WorkPermit,
  budget: SearchBudget,
  flight: Flight,
): Promise<CellOutcome> {
  const start = Date.now();
  const at = now.toISOString();
  let credentials: CredentialValues = NO_CREDENTIALS;
  const payloadHashes: string[] = [];
  const work = workGate(sql, deps.authority, permit);
  // A limit reached on the way is no failure of the publisher's: it is told apart below.
  let exhausted: QuotaExhausted | undefined;
  const metered = meteredGate(sql, feed, deps, budget, flight, work.gate);
  const gate: DispatchGate = (request) =>
    metered(request).catch((err: unknown) => {
      if (err instanceof QuotaExhausted) exhausted = err;
      throw err;
    });
  const egress = { gate, signal: deps.authority.signal };
  try {
    const ttlSec = feed.onDemand?.ttlSec;
    if (ttlSec === undefined) throw new Error("not an on-demand feed: no onDemand block");
    // Read under the permit, so a revocation is seen here or ends the fetch at its next request.
    credentials = (await deps.credentialSource?.of(feed)) ?? NO_CREDENTIALS;
    const payloads: Record<string, readonly Buffer[]> = {};
    let bodiesAcquired = true;
    for (const role of dataRoles(feed)) {
      const endpoint = feed.endpoints[role];
      const result = await fetchEndpoint(
        feed,
        role,
        guardedFeedFetch({ ...deps, egress }, endpoint?.timeoutSec),
        {
          slot: slotOf(feed),
          resolvers: domainOf(feed).resolvers,
          interpret: interpretWith(deps.importers ?? sharedImporters()),
          credentials,
          cell,
          dispatch: gate,
          ...(deps.impersonation ? { impersonation: deps.impersonation } : {}),
        },
      );
      if (result.status === "no-endpoint") throw new Error(`${role}: missing configuration`);
      if (result.status === "not-modified") throw new Error(`${role}: unexpected 304`);
      if (result.status === "partial") {
        const { failed, total } = result.partitions;
        throw new Error(`${role}: ${failed}/${total} requests failed`);
      }
      bodiesAcquired &&= result.bodyFreshness === "acquired";
      payloads[role] = result.buffers;
      payloadHashes.push(...result.payloads.map((p) => p.sha256));
    }
    const { output: parse } = await decode(deps.importers ?? sharedImporters(), {
      feed,
      mode: "cell",
      facts: {
        fetchedAt: at,
        cadenceSec: feed.cadenceSec,
        endpointUrls: endpointUrls(feed, credentials),
        cell,
      },
      payloads: plainPayloads(payloads),
      interactive: true,
    });
    const expiresAt = new Date(now.getTime() + ttlSec * 1000);
    const stamp = (drafts: readonly RecordDraft[]) =>
      drafts.map((d) => onDemandDraft(d, feed, expiresAt.toISOString()));
    const output = {
      features: stamp(parse.features),
      observations: stamp(parse.observations),
      offers: stamp(parse.offers),
    };
    const empty =
      output.features.length === 0 &&
      output.observations.length === 0 &&
      output.offers.length === 0;
    const store = async (tx: postgres.TransactionSql) => {
      const publication = await openSourcePublication(tx, [feed.id]);
      const summary = await writeSnapshotIn(publication, feed.id, output, {
        registry: deps.registry,
        instanceId: deps.instanceId,
        now: at,
        complete: false,
        fetchId: permit.attemptId,
        ...(bodiesAcquired ? { captureEvidence: "acquired" as const } : {}),
        ...(payloadHashes.length > 0 ? { payloadHashes } : {}),
      });
      logRejections(feed.id, summary);
      const answer: CellAnswer = parse.truncated
        ? "capped"
        : empty
          ? "empty"
          : summary.rejected.length > 0
            ? "partial"
            : "complete";
      await markFresh(tx, permit, cell.id, answer, now, expiresAt);
      const [liveRow] = await tx<{ live: number }[]>`
        SELECT count(*)::int AS live FROM conditions.feature
         WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`;
      const live = liveRow?.live ?? 0;
      const f = summary.counts.feature;
      const o = summary.counts.offer;
      const rejectedReadings = summary.rejected.filter((r) => r.class === "observation").length;
      const readings =
        output.observations.length - summary.observations.unchanged - rejectedReadings;
      // A cut answer is all the publisher gives for this cell, so fetching it
      // again sooner would bring the same records: the status says so instead.
      const terminal = await upsertSourceStatus(tx, feed.id, {
        freshnessWindowSec: feed.freshnessWindowSec,
        outcome: parse.truncated ? "partial" : empty ? "complete_empty" : "changed",
        ...(parse.truncated
          ? {
              error: "an answer reached the result cap; records past it are missing",
            }
          : {}),
        attemptAt: at,
        networkValidated: true,
        durationMs: Date.now() - start,
        attemptId: permit.attemptId,
        ...(payloadHashes.length > 0 ? { payloadHashes } : {}),
        publication: {
          activeEvents: live,
          rowCount: live,
          inserted: f.created + f.restored + o.created + o.restored,
          updated: f.updated + o.updated + Math.max(0, readings),
          deleted: 0,
          rejected: summary.rejected.length,
        },
      });
      await guardEffects(tx, permit, terminal);
      return answer;
    };
    return (await atDatabase(deps, () => sql.begin(store))) as CellAnswer;
  } catch (err) {
    const unwanted = !flight.sent && flight.unwanted.signal.aborted;
    if (err instanceof WorkSuperseded || deps.authority.signal.aborted || unwanted) {
      await closeSuperseded(sql, permit, unwanted ? "no read wanted it any more" : undefined).catch(
        (closeErr: unknown) =>
          coreLog.error(`[on-demand] ${feed.id}: attempt ${permit.attemptId} left open`, closeErr),
      );
      return unwanted ? "busy" : "unavailable";
    }
    const error = feedErrorMessage(feed, exhausted ?? err, credentials);
    coreLog.warn(`[on-demand] ${feed.id}: attempt ${permit.attemptId} failed: ${error}`);
    try {
      await sql.begin(async (tx) => {
        await markFailed(tx, permit, cell.id, now);
        const durationMs = Date.now() - start;
        // A limit of this instance's own backs the cell off and says nothing of the publisher.
        const terminal = exhausted
          ? { ...NOTHING_PUBLISHED, outcome: "failed", error, durationMs }
          : await upsertSourceStatus(tx, feed.id, {
              freshnessWindowSec: feed.freshnessWindowSec,
              outcome: "failed",
              attemptAt: at,
              networkValidated: false,
              durationMs,
              attemptId: permit.attemptId,
              ...(payloadHashes.length > 0 ? { payloadHashes } : {}),
              error,
            });
        await guardEffects(tx, permit, terminal);
      });
    } catch (recordErr) {
      coreLog.error(
        `[on-demand] ${feed.id}: the failure of attempt ${permit.attemptId} was not recorded`,
        recordErr,
      );
      await closeSuperseded(sql, permit).catch(() => {});
    }
    return exhausted ? "limited" : "failed";
  } finally {
    await work.drained();
  }
}
