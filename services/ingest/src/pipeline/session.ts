import {
  type AcquisitionDescriptor,
  type Facts,
  type SlotDescriptor,
  slotKey,
} from "@openconditions/importer-contract";
import {
  AcquisitionPort,
  type CatalogFeed,
  NO_CREDENTIALS,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { WorkSuperseded } from "../authority/permit.js";
import { slotOf } from "../domains.js";
import { type DecodeResult, decode } from "../importers/decode.js";
import { importers as sharedImporters } from "../importers/installed.js";
import { type Acquired, acquire } from "../importers/plan.js";
import { rawTierFor } from "../raw/tiers.js";
import {
  advanceCheckpoint,
  assertCurrent,
  type Checkpoint,
  readCheckpoint,
  wrongSlot,
} from "./checkpoint.js";
import { endpointUrls } from "./facts.js";
import { answeredOnly, heardWhole, usedAnswers } from "./heard.js";
import { PollSteps } from "./poll-steps.js";
import { finishPoll } from "./run-finish.js";
import {
  failAttemptStage,
  feedFetch,
  type PollAttempt,
  pollTurn,
  type RecordStatus,
  type RunDeps,
  type RunResult,
  type Sql,
} from "./run-types.js";
import { recordAttempt } from "./source-status.js";

/** What a poll's publication commits besides its records, in their transaction. */
export interface SessionPublication {
  /** Why the publication is no whole of what the source has in force. */
  partial?: string | undefined;
  networkValidated: boolean;
  /** The publisher's ids of the records it has ended itself. */
  ended: readonly string[];
  /** A trusted check held every record against the state, so no count has to be suspected. */
  accounted: boolean;
  /** Runs under the source's lock, before anything is written. */
  begin(tx: postgres.TransactionSql): Promise<void>;
  /** Runs once everything else is written. */
  commit(tx: postgres.TransactionSql): Promise<void>;
}

/** One poll of a feed whose reader plans its requests, and builds on a state if it keeps one. */
export interface SessionPoll {
  src: CatalogFeed;
  acquisition: AcquisitionDescriptor;
  deps: RunDeps;
  attempt: PollAttempt;
  /** The state it starts from; undefined at the first, and where its reader keeps none. */
  held: Checkpoint | undefined;
  /** The publisher's ids of the records in force, where the slot asks for them. */
  retained: readonly string[];
}

/** A decode with the state it proposes. */
type Proposal = DecodeResult & { state: NonNullable<DecodeResult["state"]> };

/** What a trusted check makes of a proposal. */
interface Checked {
  /** What is established of the source's coverage, kept beside the state. */
  coverage: Record<string, unknown>;
  partial?: string;
  /** A last look at what is stored, under the source's lock. */
  confirm?: (tx: postgres.TransactionSql) => Promise<void>;
}

/**
 * What the service checks of one slot's sessions in addition to what it checks
 * of every one, where a wrong state could end a warning people rely on.
 */
export interface TrustedChecks {
  /** Refuses a poll before anything is asked for. */
  before?(poll: SessionPoll): void;
  /** The port of a publisher whose budget every worker behind one address shares. */
  port?(poll: SessionPoll, signal: AbortSignal): AcquisitionPort;
  /** What of the answers counts as evidence; default every body, and that each answer was confirmed. */
  evidence?(port: AcquisitionPort): { networkValidated: boolean; payloadHashes: string[] };
  /** Holds the proposed state and the records against the answers; throws to refuse the poll. */
  check(poll: SessionPoll, proposal: Proposal, acquired: Acquired, port: AcquisitionPort): Checked;
}

/** The records one poll may be told are in force. */
const MAX_RETAINED = 65_536;

/**
 * Runs one poll of a session: its reader plans the requests and decodes the
 * answers over the state of the poll before, outside any transaction. The
 * records are then finished like those of any poll, and the state is replaced
 * in their transaction: only the very one the poll started from, and only
 * together with them. Whatever fails on the way leaves the state as it was, and
 * the next poll starts from it again. A reader without a state is given the
 * answers alone, and only its records are stored.
 */
export async function runSession(
  src: CatalogFeed,
  acquisition: AcquisitionDescriptor,
  deps: RunDeps,
  attempt: PollAttempt,
  checks?: TrustedChecks,
): Promise<RunResult> {
  const start = Date.now();
  const slot = slotOf(src);
  const steps = new PollSteps(start);
  const importers = deps.importers ?? sharedImporters();
  const ends = AbortSignal.any([
    AbortSignal.timeout(acquisition.timeoutSec * 1000),
    ...(deps.egress ? [deps.egress.signal] : []),
  ]);
  // What ends only the acquisition and its decode stops no publication of what they came to.
  const signal = deps.signal ? AbortSignal.any([ends, deps.signal]) : ends;
  const recordStatus: RecordStatus = async (update, states) => {
    deps.egress?.signal.throwIfAborted();
    const all = heardWhole(src, states ?? "missing");
    const heard = usedAnswers(update) ? { heard: states ? all : answeredOnly(all) } : {};
    await recordAttempt(attempt, { attemptAt: attempt.at, ...update, ...heard });
  };
  const failed = (stage: "fetch" | "parse", err: unknown) => {
    if (err instanceof WorkSuperseded || deps.egress?.signal.aborted) throw err;
    const credentials = deps.credentials ?? NO_CREDENTIALS;
    return failAttemptStage(stage, src, credentials, start, recordStatus, err);
  };

  const key = slotKey(src.domain, slot.id);
  let poll: SessionPoll;
  let port: AcquisitionPort;
  let facts: Facts;
  let acquired: Acquired;
  try {
    const held = slot.state && (await readCheckpoint(deps.sql, src.id));
    if (held && held.slot !== key) throw new Error(wrongSlot(src.id, held.slot, key));
    if (held && Date.parse(attempt.at) < Date.parse(held.asOf)) {
      throw new Error(`${src.id}: a poll of ${attempt.at} cannot follow one of ${held.asOf}`);
    }
    const retained = slot.facts?.retained ? await recordsInForce(deps.sql, src, slot, attempt) : [];
    poll = { src, acquisition, deps, attempt, held, retained };
    checks?.before?.(poll);
    if (acquisition.sharedBudget && checks?.port === undefined) {
      throw new Error(`${key}: nothing here pays for its requests`);
    }
    port = checks?.port?.(poll, signal) ?? ownPort(poll, signal);
    facts = {
      fetchedAt: attempt.at,
      cadenceSec: src.cadenceSec,
      endpointUrls: endpointUrls(src, deps.credentials ?? NO_CREDENTIALS),
      ...(slot.facts?.retained ? { retained: [...retained] } : {}),
    };
    try {
      const state = held ? { state: held } : {};
      acquired = await acquire(importers, { feed: src, facts, port, signal, ...state });
    } finally {
      await port.close();
    }
  } catch (err) {
    return failed("fetch", err);
  }
  steps.lap("fetch");

  const turn = pollTurn(src, deps, steps);
  try {
    const { held } = poll;
    let decoded: DecodeResult;
    let session: SessionPublication;
    const evidence = (checks?.evidence ?? everyAnswer)(port);
    try {
      decoded = await decode(importers, {
        feed: src,
        mode: "full",
        facts,
        acquired,
        signal,
        turn,
        ...(held ? { state: held } : {}),
      });
      signal.throwIfAborted();
      const { state } = decoded;
      if (slot.state !== undefined && state === undefined)
        throw new Error(`${src.id}: its reader proposed no state`);
      const ended = decoded.output.ended ?? [];
      checkEnded(src, slot, ended, acquired);
      const checked = state && checks?.check(poll, { ...decoded, state }, acquired, port);
      session = {
        partial: checked?.partial,
        networkValidated: evidence.networkValidated,
        ended,
        accounted: checked !== undefined,
        async begin(tx) {
          if (slot.state !== undefined) await assertCurrent(tx, src.id, held);
          ends.throwIfAborted();
          await checked?.confirm?.(tx);
        },
        async commit(tx) {
          if (state !== undefined)
            await advanceCheckpoint(tx, src.id, {
              base: held,
              ...state,
              slot: key,
              asOf: attempt.at,
              coverage: checked?.coverage ?? {},
              importer: acquired.importer.digest,
              documents: slot.state?.documents,
            });
          ends.throwIfAborted();
        },
      };
    } catch (err) {
      return await failed("parse", err);
    }
    steps.lap("parse");
    return await finishPoll(
      {
        src,
        deps,
        attempt,
        start,
        steps,
        recordStatus,
        identity: {
          at: attempt.at,
          id: attempt.id,
          permit: attempt.permit,
          payloadHashes: evidence.payloadHashes,
          heard: (believed, refused) => {
            const all = heardWhole(src, believed ? "heard" : "withheld", refused);
            return evidence.networkValidated ? all : answeredOnly(all);
          },
        },
        statesComplete: true,
        states: { confirmed: evidence.networkValidated, standIn: false },
        offersLeftOut: false,
        ...(acquired.lacks === undefined ? {} : { warning: acquired.lacks }),
        // A record left out would be missing from every later poll too: the state counts it as told.
        atomicCandidate: slot.state !== undefined || slot.atomicCandidate === true,
        session,
      },
      slot,
      decoded.output,
      {
        heldPayload: port.answers.length > 0,
        skipped: decoded.skipped,
        ...(decoded.inspection ? { snapshotInspection: decoded.inspection } : {}),
      },
    );
  } finally {
    turn.end();
  }
}

/** The feed's own fetch within the slot's budgets, each body archived where the feed keeps any. */
function ownPort({ src, acquisition, deps, attempt }: SessionPoll, signal: AbortSignal) {
  const fetchedAt = new Date(attempt.at);
  const { raw } = deps;
  const tier = rawTierFor(src, "feed");
  return new AcquisitionPort({
    limits: acquisition,
    fetch: feedFetch(src, deps),
    signal,
    now: () => fetchedAt.getTime(),
    capture: async (payload, body) => {
      if (!raw || !tier) return;
      const { id: fetchId, permit } = attempt;
      const meta = { sourceId: src.id, fetchId, fetchedAt, tier, url: payload.url, permit };
      await raw.capture(meta, body, payload);
    },
  });
}

const everyAnswer = (port: AcquisitionPort) => ({
  networkValidated: port.answers.every(({ confirmed }) => confirmed),
  payloadHashes: port.answers
    .filter(({ body }) => body !== undefined)
    .map((answer) => port.payloadOf(answer).sha256),
});

/** The publisher's ids of the source's records that are still in force at the poll. */
async function recordsInForce(
  sql: Sql,
  src: CatalogFeed,
  slot: SlotDescriptor,
  { at }: PollAttempt,
): Promise<string[]> {
  const table = slot.kind === "situations" ? "situation" : "feature";
  const rows = await sql<{ id: string }[]>`
    SELECT record #>> '{provenance,recordId}' AS id FROM conditions.${sql(table)}
     WHERE source_id = ${src.id} AND tombstoned_at IS NULL
       AND (expires_at IS NULL OR expires_at > ${at}::timestamptz)
     LIMIT ${MAX_RETAINED + 1}`;
  if (rows.length > MAX_RETAINED) throw new Error(`${src.id}: too many records in force to ask of`);
  return rows.map(({ id }) => id);
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * An empty answer is no statement: what ends a record names it in this very
 * poll. What the state has ended, ended when the state was accepted.
 */
function checkEnded(
  src: CatalogFeed,
  slot: SlotDescriptor,
  ended: readonly string[],
  { operations }: Acquired,
): void {
  const answers = Object.keys(slot.operations ?? {});
  for (const id of ended) {
    if (!operations.occurs(id, literal(id), answers)) {
      throw new Error(`${src.id}: ${id} is ended without an answer that names it`);
    }
  }
}
