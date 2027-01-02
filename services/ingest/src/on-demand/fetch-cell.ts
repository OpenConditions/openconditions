import { coreLog } from "@openconditions/core/server";
import type {
  CatalogFeed,
  Cell,
  CredentialValues,
  DispatchGate,
  ImpersonationClient,
  LookupFn,
  RecordDraft,
} from "@openconditions/ingest-framework";
import {
  fetchEndpoint,
  NO_CREDENTIALS,
  ProviderBudgetSpent,
  skippedRecords,
} from "@openconditions/ingest-framework";
import type { Registry } from "@openconditions/model";
import { openSourcePublication, writeSnapshotIn } from "@openconditions/storage";
import type postgres from "postgres";
import { executionDigest } from "../acquisition/execution.js";
import { assertPermitted } from "../acquisition/permit.js";
import type { WorkAuthority } from "../authority/lease.js";
import { admitWorkIn, NOTHING_PUBLISHED, type WorkPermit } from "../authority/permit.js";
import { admit, carryOut, type Work } from "../authority/work.js";
import { NoRoom, type StorageGuard } from "../capacity/guard.js";
import type { Allocation, Hold } from "../capacity/reservations.js";
import { MIB, workingSet } from "../capacity/sizing.js";
import type { CredentialSource } from "../credentials/source.js";
import { domainOf, slotOf } from "../domains.js";
import { feedErrorMessage } from "../feed-error.js";
import { interpretWith } from "../importers/auxiliary.js";
import { decode, importerOf } from "../importers/decode.js";
import { importers as sharedImporters } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";
import { WorkTurn } from "../importers/work-turn.js";
import { endpointUrls, plainPayloads } from "../pipeline/facts.js";
import { answeredOnly, heardWhole } from "../pipeline/heard.js";
import { logRejections, stampAttribution } from "../pipeline/publish.js";
import { dataRoles, guardedFeedFetch } from "../pipeline/run.js";
import { turnGroup } from "../pipeline/run-types.js";
import { type SourceStatusUpdate, upsertSourceStatus } from "../pipeline/source-status.js";
import { logUnlicensed } from "../pipeline/unlicensed-sources.js";
import { mayAcquire, type ReadAccess } from "./access.js";
import type { SearchBudget } from "./budget.js";
import { placedRecords } from "./cell-area.js";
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
  impersonation?: ImpersonationClient;
  /** What decodes the answers; defaults to the process's own runner. */
  importers?: ImporterRunner;
  /**
   * The turns cell fetches take at the database, fewer than its connections, so
   * that a read of what is stored never waits for all of them; absent, unbounded.
   */
  databaseTurns?: Gate;
  /** Why no cell may be fetched now, for want of room; absent, one always may. */
  held?: () => Hold | undefined;
  storage?: StorageGuard;
}

/**
 * How a cell read ended: with what is stored for it now ({@link CellAnswer}, by
 * this fetch or another's), or without: the fetch `failed` (or failed recently and
 * backs off), the quota of the source, the caller or the instance left no request
 * (`limited`), or the read's own budget none for this cell (`over_budget`), other
 * work of the cell is under way elsewhere (`busy`), or this process may not ask the
 * publisher at all or has no reader for its answer (`unavailable`).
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

/** The pool a cell is written through, each transaction in its turn at the database. */
const inTurn = (
  sql: postgres.Sql,
  { databaseTurns }: FetchCellDeps,
): Pick<postgres.Sql, "begin"> =>
  databaseTurns === undefined
    ? sql
    : {
        // Without a signal a turn always comes, so there is always an answer.
        begin: ((write: (tx: postgres.TransactionSql) => Promise<unknown>) =>
          databaseTurns.run(NEVER, () => sql.begin(write))) as postgres.Sql["begin"],
      };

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
 * sources at a time; then, if the reader of its answer is installed, one short transaction admits it (`admitWorkIn`), looks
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
  access: ReadAccess,
): CellInterest {
  assertPermitted(feed);
  if (!mayAcquire(access, feed.id)) return settled("unavailable");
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
      // Nothing is claimed of a quota, or asked of a publisher, for an answer nothing could decode.
      if (!(await hasReader(feed, deps.importers ?? sharedImporters()))) return "unavailable";
      let claim: Allocation | undefined;
      try {
        const input = feed.acquisitionLimits?.bytes ?? MIB * requestsPerCell(feed);
        claim = await deps.storage?.admit("demand", "database", workingSet(input).total);
        const now = deps.now();
        const claimed = await claims.run(signal, () => claimCell(feed, cell, deps.authority, now));
        if (claimed === undefined) return undefined;
        if (!("permit" in claimed)) return claimed.outcome;
        return await fetchAndWrite(
          sql,
          feed,
          cell,
          deps,
          now,
          claimed.permit,
          claimed.cellDay,
          budget,
          flight,
          claim,
        );
      } catch (error) {
        if (error instanceof NoRoom) return "unavailable";
        throw error;
      } finally {
        await claim?.release();
      }
    }),
  );
  return outcome ?? "busy";
}

/** The sources found without a reader: said once, until one is installed. */
const readerless = new Set<string>();

/** Whether the reader of a feed's format is installed and can run here. */
async function hasReader(feed: CatalogFeed, importers: ImporterRunner): Promise<boolean> {
  try {
    await importerOf(importers, feed);
    readerless.delete(feed.id);
    return true;
  } catch (err) {
    if (!readerless.has(feed.id)) {
      const why = feedErrorMessage(feed, err, NO_CREDENTIALS);
      coreLog.error(`[on-demand] ${feed.id}: not fetched: ${why}`);
    }
    readerless.add(feed.id);
    return false;
  }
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
  feed: CatalogFeed,
  cell: Cell,
  authority: WorkAuthority,
  now: Date,
): Promise<{ permit: WorkPermit; cellDay: string | null } | { outcome: CellOutcome }> {
  let cellDay: string | null = null;
  if (wasRefused(feed.id, now)) return { outcome: "limited" };
  try {
    const admission = await admit(authority, async (tx, owner, options) => {
      const admitted = await admitWorkIn(
        tx,
        owner,
        { feed, purpose: "cell", scope: `cell:${cell.id}`, at: now.toISOString() },
        options,
      );
      if ("refused" in admitted) return admitted;
      // Another process may have answered it, or failed to, while this one waited its turn.
      const entry = (await readLedger(tx, feed.id, [cell.id])).get(cell.id);
      const state = cellState(entry, now);
      if (state === "fresh" && entry?.answer) throw new NotClaimed(entry.answer);
      if (state === "backoff") throw new NotClaimed("failed");
      const paid = await takeCellTokens(tx, feed);
      if (!paid) throw new NotClaimed("limited");
      cellDay = paid.day;
      return admitted;
    });
    if ("permit" in admission) return { ...admission, cellDay };
    const { reason } = admission.refused;
    if (reason === "paused") return { outcome: "limited" };
    return { outcome: reason === "busy" || reason === "outstanding" ? "busy" : "unavailable" };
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
  feed: CatalogFeed,
  deps: FetchCellDeps,
  budget: SearchBudget,
  flight: Flight,
  gate: Work["gate"],
  prepaidDay: string | null,
): DispatchGate {
  let paid = requestsPerCell(feed);
  return async (request) => {
    if (!flight.sent) flight.unwanted.signal.throwIfAborted();
    let cellDay = prepaidDay;
    if (paid > 0) paid -= 1;
    else {
      const extra =
        budget.take(1) === undefined && (await takeCellTokens(deps.authority.store, feed, 1));
      if (!extra) throw new QuotaExhausted("the request limit of the source or the read is spent");
      cellDay = extra.day;
    }
    flight.sent = true;
    return gate(request, { cellDay });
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
  cellDay: string | null,
  budget: SearchBudget,
  flight: Flight,
  claim?: Allocation,
): Promise<CellOutcome> {
  const start = Date.now();
  /** What its requests go by, once its fetch was admitted; every message is cleared of it. */
  let credentials: CredentialValues = NO_CREDENTIALS;
  const payloadHashes: string[] = [];
  // Neither the log nor an attempt says which place was asked about.
  const name = `${feed.id} (attempt ${permit.attemptId})`;
  // A limit reached on the way is no failure of the publisher's: it is told apart below.
  let exhausted: QuotaExhausted | undefined;
  try {
    const end = await carryOut({ authority: deps.authority, sql: inTurn(sql, deps) }, permit, {
      name,
      describe: (err) => feedErrorMessage(feed, err, credentials),
      run: async (work) => {
        const metered = meteredGate(feed, deps, budget, flight, work.gate, cellDay);
        const gate: DispatchGate = (request) =>
          metered(request).catch((err: unknown) => {
            if (err instanceof QuotaExhausted || err instanceof ProviderBudgetSpent)
              exhausted = err;
            throw err;
          });
        // Read under the permit, so a revocation is seen here or ends the fetch at its next request.
        credentials = (await deps.credentialSource?.of(feed)) ?? NO_CREDENTIALS;
        const egress = { gate, signal: work.signal, permit, credentials };
        const turn = new WorkTurn(name, {
          group: turnGroup(feed),
          room: async ({ bytes }) => claim?.resize(workingSet(bytes).total),
        });
        try {
          const write = await readCell(
            feed,
            cell,
            deps,
            now,
            egress,
            payloadHashes,
            start,
            turn,
            claim,
          );
          return await write(work);
        } finally {
          turn.end();
        }
      },
      unwanted: () =>
        !flight.sent && flight.unwanted.signal.aborted ? "no read wanted it any more" : undefined,
      async failed(tx, err) {
        await markFailed(tx, permit, cell.id, now);
        const error = feedErrorMessage(feed, exhausted ?? err, credentials);
        const durationMs = Date.now() - start;
        // A limit of this instance's own backs the cell off and says nothing of the publisher.
        if (exhausted) return { ...NOTHING_PUBLISHED, outcome: "failed", error, durationMs };
        return upsertSourceStatus(tx, feed.id, {
          freshnessWindowSec: feed.freshnessWindowSec,
          outcome: "failed",
          attemptAt: now.toISOString(),
          networkValidated: false,
          durationMs,
          ...(payloadHashes.length > 0 ? { payloadHashes } : {}),
          error,
        });
      },
    });
    if ("result" in end) return end.result;
    return !flight.sent && flight.unwanted.signal.aborted ? "busy" : "unavailable";
  } catch (err) {
    coreLog.warn(
      `[on-demand] ${name} failed: ${feedErrorMessage(feed, exhausted ?? err, credentials)}`,
    );
    return exhausted ? "limited" : "failed";
  }
}

/** Fetches and decodes a cell, and returns what writes it in the transaction that ends its work. */
async function readCell(
  feed: CatalogFeed,
  cell: Cell,
  deps: FetchCellDeps,
  now: Date,
  egress: Pick<Work, "gate" | "signal" | "permit"> & { credentials: CredentialValues },
  payloadHashes: string[],
  start: number,
  turn: WorkTurn,
  claim?: Allocation,
): Promise<(work: Work) => Promise<CellAnswer>> {
  const at = now.toISOString();
  const { permit, credentials, signal } = egress;
  const ttlSec = feed.onDemand?.ttlSec;
  if (ttlSec === undefined) throw new Error("not an on-demand feed: no onDemand block");
  const payloads: Record<string, readonly Buffer[]> = {};
  const incomplete: string[] = [];
  for (const role of dataRoles(feed)) {
    const endpoint = feed.endpoints[role];
    const result = await fetchEndpoint(
      feed,
      role,
      guardedFeedFetch({ ...deps, egress }, endpoint),
      {
        slot: slotOf(feed),
        resolvers: domainOf(feed).resolvers,
        interpret: interpretWith(deps.importers ?? sharedImporters(), signal),
        signal,
        credentials,
        cell,
        ...(deps.impersonation ? { impersonation: deps.impersonation } : {}),
      },
    );
    if (result.status === "no-endpoint") throw new Error(`${role}: missing configuration`);
    if (result.status === "not-modified") throw new Error(`${role}: unexpected 304`);
    if (result.status === "partial") {
      const { failed, total } = result.partitions;
      throw new Error(`${role}: ${failed}/${total} requests failed`);
    }
    payloads[role] = result.buffers;
    if (result.incomplete !== undefined) incomplete.push(`${role}: ${result.incomplete}`);
    payloadHashes.push(...result.payloads.map((p) => p.sha256));
  }
  const { output: parse, skipped } = await decode(deps.importers ?? sharedImporters(), {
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
    turn,
    signal,
  });
  logUnlicensed(feed.id, parse.unlicensed?.sources);
  const placed = placedRecords(parse, cell, slotOf(feed).cellReach);
  const expiresAt = new Date(now.getTime() + ttlSec * 1000);
  const stamp = (drafts: readonly RecordDraft[]) =>
    drafts.map((d) => onDemandDraft(d, feed, expiresAt.toISOString()));
  const output = {
    features: stamp(placed.features),
    observations: stamp(placed.observations),
    offers: stamp(placed.offers),
  };
  const none =
    output.features.length === 0 && output.observations.length === 0 && output.offers.length === 0;
  const unread = skippedRecords(skipped) + (parse.rejected ?? 0);
  if (parse.truncated) incomplete.push("an answer reached the result cap");
  /** Why what is stored of the cell is not what there is, where that is the publisher's doing. */
  const shortfall = [
    ...incomplete.map((why) => `${why}; records past it are missing`),
    ...(placed.strays > 0 ? [`${placed.strays} records lie elsewhere than was asked about`] : []),
    ...(none && unread > 0 ? [`none of the ${unread} records of the answer could be used`] : []),
  ].join("; ");
  return async (work) => {
    let answer: CellAnswer = "complete";
    await work.close(async (tx) => {
      await claim?.hold(tx);
      const publication = await openSourcePublication(tx, [feed.id]);
      const summary = await writeSnapshotIn(publication, feed.id, output, {
        registry: deps.registry,
        instanceId: deps.instanceId,
        now: at,
        complete: false,
        fetchId: permit.attemptId,
        ...(payloadHashes.length > 0 ? { payloadHashes } : {}),
      });
      logRejections(feed.id, summary);
      // Nothing stored of records that are there is no empty answer.
      const lacking = unread + placed.strays + summary.rejected.length;
      answer =
        incomplete.length > 0 ? "capped" : lacking > 0 ? "partial" : none ? "empty" : "complete";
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
      // It is all the publisher gives for this cell, so fetching it again
      // sooner would bring the same records: the status says what it lacks instead.
      const heard = heardWhole(feed);
      const update: SourceStatusUpdate = {
        freshnessWindowSec: feed.freshnessWindowSec,
        outcome: shortfall !== "" ? "partial" : none ? "complete_empty" : "changed",
        heard: shortfall !== "" ? answeredOnly(heard) : heard,
        ...(shortfall !== "" ? { error: shortfall } : {}),
        ...(Object.keys(skipped).length > 0 ? { skipped } : {}),
        ...(parse.unlicensed ? { unlicensedSources: parse.unlicensed.sources } : {}),
        attemptAt: at,
        networkValidated: true,
        durationMs: Date.now() - start,
        ...(payloadHashes.length > 0 ? { payloadHashes } : {}),
        publication: {
          wrote: ["offers", "records"],
          activeEvents: live,
          rowCount: live,
          inserted: f.created + f.restored + o.created + o.restored,
          updated: f.updated + o.updated + Math.max(0, readings),
          deleted: 0,
          rejected: lacking,
        },
      };
      return upsertSourceStatus(tx, feed.id, update, permit.schedule);
    });
    return answer;
  };
}
