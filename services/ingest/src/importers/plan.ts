import {
  type Facts,
  type InvocationInput,
  type ReadAnswer,
  sessionOf,
  slotKey,
} from "@openconditions/importer-contract";
import { type CatalogFeed, readerFeed } from "@openconditions/ingest-framework";
import { requestsOf } from "../acquisition/requests.js";
import { domainOf, slotOf } from "../domains.js";
import type { InstalledArtifact } from "./artifacts.js";
import { ImporterError } from "./child-process.js";
import { assertReads, factsFor, type HeldState, limitsOf, sha256, stateInput } from "./decode.js";
import {
  type Answered,
  assertSaid,
  Operations,
  type PlannedAnswer,
  type PlannedRequest,
  receiptsOf,
} from "./operations.js";
import type { ImporterRunner } from "./runner.js";

/**
 * Makes the requests of one poll. It owns everything a reader may not decide:
 * credentials, pacing, retries, the budget and what is kept of an answer.
 */
export interface OperationPort {
  /**
   * Told of a whole round before its first request. What the port shares with other polls and
   * needs for all of them it takes here, at once: one by one, two polls could wait for each other.
   */
  begin?(round: readonly PlannedRequest[]): Promise<void>;
  /** Makes one request the plan asked for and {@link Operations} admitted. */
  perform(request: PlannedRequest): Promise<PlannedAnswer>;
  /**
   * Told once the reader has seen a round's answers: `read` is what it said of
   * each one it read whole, undefined for one it could not. Only the first may
   * be kept for later polls. A throw refuses the poll.
   */
  settle?(answers: readonly Answered[]): Promise<void>;
}

export interface AcquireRequest {
  feed: CatalogFeed;
  facts: Facts;
  state?: HeldState;
  port: OperationPort;
  signal?: AbortSignal;
}

export interface Acquired {
  /** Every answer, in the order asked. */
  answers: Answered[];
  /** The reader that planned them, which alone may decode them. */
  importer: InstalledArtifact;
  operations: Operations;
  /** What the publisher lists and the plan left out on purpose. */
  lacks?: string;
}

/**
 * Acquires a feed's payloads by its reader's plan. Each round gives the reader
 * the answers since the last one and what it carried forward itself, and gets
 * the next requests back; the child is free again while they are made. Rejects
 * on a request the slot does not declare, an argument the reader was never
 * given, a round or a budget too many, and answers the reader refuses.
 */
export async function acquire(runner: ImporterRunner, request: AcquireRequest): Promise<Acquired> {
  const { feed, state, port, signal } = request;
  const slot = slotOf(feed);
  const domain = domainOf(feed);
  const key = slotKey(domain.id, slot.id);
  const { plan } = requestsOf(feed);
  if (plan === undefined) throw new Error(`feed ${feed.id} is not acquired by a plan`);
  const acquisition = plan.limits;
  const refusal = domain.refuseFeed?.(feed);
  if (refusal !== undefined) throw new Error(refusal);
  const facts = factsFor(slot, request.facts, "full");
  const importer = await runner.artifact(`${domain.id}/${slot.family}`);
  if (importer.slots.find((served) => served.slot === key)?.plan !== true) {
    throw new Error(`the importer ${importer.family} has no plan for ${key}`);
  }
  if (state !== undefined) assertReads(importer, key, state);
  const operations = new Operations(plan, {
    at: facts.fetchedAt,
    ...(facts.retained ? { retained: facts.retained } : {}),
    ...(state ? { state: state.data } : {}),
  });
  const answers: Answered[] = [];
  let progress: Buffer | undefined;

  /** One round: the reader sees `round`, and the port learns what it could read of it. */
  const next = async (round: readonly Answered[]) => {
    const inputs: InvocationInput[] = [];
    const bodies: Buffer[] = [];
    let bytes = 0;
    const hold = (data: Buffer, role: string, use: InvocationInput["use"]) => {
      inputs.push({
        role,
        use,
        encoding: "identity",
        delivery: "held",
        digest: sha256(data),
        bytes: data.length,
      });
      bodies.push(data);
      bytes += data.length;
    };
    const receipts = receiptsOf(round, (body, role) => hold(body, role, "payload"));
    if (state !== undefined) hold(Buffer.from(state.data), "main", "state");
    if (progress !== undefined) hold(progress, "main", "progress");
    const { done, artifacts } = await runner.run(importer, {
      lane: slot.lane ?? "small",
      bytes,
      invoke: {
        type: "invoke",
        slot: key,
        operation: "plan",
        feed: { ...readerFeed(feed, domain) },
        facts,
        inputs,
        receipts,
        ...stateInput(state),
        limits: limitsOf(slot),
      },
      bodies,
      classes: new Set(),
      ...(signal ? { signal } : {}),
    });
    const { plan: step } = done;
    if (step === undefined) throw new Error(`the importer ${importer.family} returned no plan`);
    judge(round, step.read, "refuse" in step);
    await port.settle?.(round);
    if ("refuse" in step) throw new ImporterError("decode", step.refuse);
    progress = artifacts.get("progress")?.data;
    return step;
  };

  /** The answers the reader has not seen yet. */
  let round: Answered[] = [];
  for (let rounds = 0; rounds < acquisition.rounds; rounds++) {
    const step = await next(round);
    if ("finish" in step) {
      // Where a record ends by its absence, what is left out would end.
      const keeps = sessionOf(slot, feed) && slot.completeness?.absence === "kept";
      if (step.lacks !== undefined && slot.messageWindow === undefined && !keeps) {
        throw new Error(`the importer ${importer.family} may leave nothing out`);
      }
      operations.finish();
      return { answers, importer, operations, ...(step.lacks ? { lacks: step.lacks } : {}) };
    }
    round = [];
    // All of the step before any of it: one request too many costs nothing.
    const asked = operations.admit(step.operations);
    await port.begin?.(asked);
    for (const planned of asked) {
      signal?.throwIfAborted();
      let answer: PlannedAnswer;
      try {
        answer = await port.perform(planned);
      } catch (err) {
        // What came before it was paid for: the reader still says what of it may be kept.
        if (port.settle && round.length > 0 && !signal?.aborted) await next(round);
        throw err;
      }
      signal?.throwIfAborted();
      operations.answered(planned, answer);
      const { status, body, fetchedAt } = answer;
      round.push({ request: planned, status, fetchedAt, ...(body ? { body } : {}) });
    }
    answers.push(...round);
  }
  throw new Error(`${acquisition.name}: the plan does not end within ${acquisition.rounds} rounds`);
}

/** Notes what the reader said of each answer of its round, which the answer has to say itself. */
function judge(
  round: readonly Answered[],
  read: readonly ReadAnswer[] | undefined,
  refused: boolean,
): void {
  const all = refused ? [] : round.map((_, receipt) => ({ receipt }));
  for (const said of read ?? all) {
    const answer = round[said.receipt];
    if (answer === undefined || answer.read !== undefined) {
      throw new Error(`the plan speaks of answer ${said.receipt}, which its round did not give it`);
    }
    assertSaid(said, answer.body);
    answer.read = said;
  }
}
