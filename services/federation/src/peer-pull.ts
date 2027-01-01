/**
 * The receiving side of the pull: for each peer whose record says what to
 * receive, asks for grants, checks them when their sources should have
 * something new, and reads what changed.
 *
 * Checks and erasures can run while a data page is in flight. Data turns
 * alternate between current walks and history when both are waiting.
 * Pages are paced by what the peer serves in a minute, and wait alone: checks
 * and erasures go on while they do. Everything a round has done is in the
 * database, and a restart goes on from the page it had reached. Each peer has
 * rounds of its own: one that is slow, failing or far behind delays no other.
 *
 * A peer nothing is wanted of any more is still asked for the erasures of what
 * it gave, as often as any other, for as long as anything of it is held here.
 */

import {
  type Answered,
  answersNames,
  backoffSec,
  type CheckResult,
  ChecksAnswer,
  CONTROL_TIMEOUT_MS,
  ControlsPage,
  CurrentPage,
  canRepair,
  canServe,
  checksRequest,
  completeChecks,
  controlsRequest,
  DisposalPending,
  type Due,
  EventsPage,
  type EventsRequest,
  FEDERATION_JSON,
  FEDERATION_REASON_HEADER,
  type GrantOutcome,
  GrantRefusal,
  GrantsAnswer,
  grantClock,
  grantsMismatch,
  type HeldGrant,
  type History,
  heldGrants,
  type InstanceKey,
  isPeerBlocked,
  landControlsPage,
  landCurrentPage,
  landEventsPage,
  loadPeerVersions,
  MAX_CHECKS,
  MAX_QUIET_SEC,
  MESSAGE_MAX_BYTES,
  type NonceStore,
  needsCurrentWalk,
  nextCheck,
  nextPageRequest,
  type PageContext,
  type PeerRecord,
  PROTOCOL_VERSION,
  peerRouteUrl,
  QUIET_CHECK_SEC,
  reclaimReceived,
  recordAvailability,
  recordPeerFailure,
  releaseUnserviceable,
  selectionHash,
  settleChecked,
  signedPeerRequest,
  suspendPacedGrants,
  takeChecks,
  takeGrants,
  takeHistory,
  takeRefusal,
  verifyPeerResponse,
  type WantedSource,
} from "@openconditions/federation";
import type { Registry } from "@openconditions/model";
import { readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { PULL_ROUTES } from "./pull-routes.js";
import { PullTurns } from "./pull-turns.js";

/** How long one round goes on before the peer's next, so no round holds its place for good. */
const ROUND_MS = 20_000;
/** The longest a peer can ask to be left alone: no check or erasure waits on its word alone for longer. */
const MAX_RETRY_SEC = 3600;

/** How long a peer's answer may take. */
const ANSWER_TIMEOUT_MS = 30_000;

/** How often grants held are asked for again: well before half their time is over, when they are extended. */
const RENEW_MS = 86_400_000;

/** How long to wait before asking again for a source refused. */
const REFUSED_RETRY_MS = 10 * 60_000;
/** The same for one not held for a reason of this instance's own, or of which nothing is published yet. */
const UNHELD_RETRY_MS = 60_000;

export interface PullDeps {
  sql: postgres.Sql;
  controlSql?: postgres.Sql;
  controlFetch?: typeof fetch;
  registry: Registry;
  localInstanceId: string;
  signingKey: (sql: postgres.Sql) => Promise<InstanceKey | undefined>;
  fetchImpl: typeof fetch;
  nonceStore: NonceStore;
  now: () => string;
  implausible?: (geometry: unknown) => string[];
  log: { info: (line: string) => void; warn: (line: string) => void };
  /** Between 0 and 1; `Math.random` unless a test says otherwise. */
  random?: () => number;
  /** A separate control turn found work before the next data timer. */
  wake?: () => void;
}

/** Local preemption consumes the page budget but implies no peer failure or pacing. */
class Interrupted extends Error {}

type DeliveryDelay = "delivery-too-large" | "delivery-day-spent";

/** The peer is there and asked to be asked later. */
class PeerPaced extends Error {
  constructor(
    message: string,
    readonly retryAfterSec: number,
    readonly delivery?: DeliveryDelay,
  ) {
    super(message);
  }
}

/** The peer did not answer, or not as a peer that is well. */
class PeerUnavailable extends Error {
  constructor(
    message: string,
    readonly retryAfterSec = 0,
  ) {
    super(message);
  }
}

/** The peer answered with something no conforming peer sends. */
class PeerFault extends Error {
  constructor(
    readonly failure: "signature" | "schema",
    message: string,
  ) {
    super(message);
  }
}

/** Reads a body of at most `max` bytes, cancelling the stream past it. */
async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > max) throw new PeerFault("schema", `the answer is larger than ${max} bytes`);
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** How long a peer that answered 429 or 503 asked not to be asked again. */
function retryAfterOf(res: Response): number {
  const asked = Number(res.headers.get("retry-after"));
  return Number.isFinite(asked) && asked > 0 ? Math.min(Math.max(asked, 1), MAX_RETRY_SEC) : 60;
}

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: Error };
}

/** What every answer says of itself. */
interface Enveloped {
  origin: string;
  audience: string;
  history: History;
}

/** The minute a budget is counted over, and how much the ways of two requests may differ. */
const BUDGET_WINDOW_MS = 62_000;

/** Requests of one kind, never more in any minute than the peer serves. */
class Pace {
  #perMinute = Number.POSITIVE_INFINITY;
  #sent: number[] = [];
  #heldUntil = 0;

  allow(perMinute: number): void {
    this.#perMinute = perMinute;
  }

  /** Nothing of the kind before `until`, as the peer asked. */
  hold(until: number): void {
    this.#heldUntil = Math.max(this.#heldUntil, until);
  }

  note(now: number): void {
    this.#sent = [...this.#sent.filter((at) => at > now - BUDGET_WINDOW_MS), now];
  }

  /** When the next may be sent. */
  next(): number {
    const last = this.#sent.at(-this.#perMinute);
    return Math.max(this.#heldUntil, last === undefined ? 0 : last + BUDGET_WINDOW_MS);
  }
}

/** Whether the next page of a grant begins a walk of everything, which has a budget of its own. */
const beginsWhole = ({ walk, base }: HeldGrant): boolean =>
  walk === null ? base === null : walk.page === 1 && walk.base === null;

/** One peer's pull, kept across its rounds. */
export class PeerPull {
  /** When each grant is checked next (epoch ms); one not named is due. */
  readonly #due = new Map<number, number>();
  readonly #work = new Map<number, Due>();
  /** How often in a row a grant's publisher did not know what it had given out itself. */
  readonly #invalid = new Map<number, number>();
  /** A retry of one selection must not reopen a different one released locally. */
  #renewAt = 0;
  #started = false;
  #suspendedUntil = 0;
  readonly #retryAt = new Map<string, number>();
  readonly #backoff = new Map<string, { at: number; failures: number; delivery?: DeliveryDelay }>();
  readonly #urgent = new Set<number>();
  #flight: AbortController | undefined;
  #wake = false;
  #failures = 0;
  #checking = false;
  #controlRetry = 0;
  #controlFailures = 0;
  #nextDiscovery = 0;
  readonly #turns = new PullTurns();
  readonly #pages = new Pace();
  readonly #wholeWalks = new Pace();
  /** What was last said of each source, so a lasting refusal is said once. */
  readonly #said = new Map<string, string>();

  constructor(
    readonly deps: PullDeps,
    readonly wanted: readonly WantedSource[],
  ) {}

  /**
   * One round with the peer as it is trusted now. Returns how long to wait
   * for the next, in milliseconds. A failure is counted against the peer's
   * health and answered with patience, never thrown.
   */
  async round(peer: PeerRecord): Promise<number> {
    const { sql, now, log } = this.deps;
    try {
      if (await isPeerBlocked(sql, peer.instanceId)) return MAX_QUIET_SEC * 1000;
      const peerVersions = await loadPeerVersions(sql, peer.instanceId);
      if (peerVersions === undefined) return 60_000;
      const wait = await this.#run(peer, peerVersions);
      if ([...this.#backoff.values()].some((delay) => delay.failures > 0)) return wait;
      if (this.#failures > 0) log.info(`${peer.instanceId} answers again`);
      this.#failures = 0;
      if (this.#controlFailures === 0) await recordAvailability(sql, peer.instanceId, true, now());
      return wait;
    } catch (err) {
      if (err instanceof DisposalPending) return 1000;
      if (err instanceof PeerPaced) return err.retryAfterSec * 1000;
      this.#failures += 1;
      if (err instanceof PeerFault) {
        await recordPeerFailure(sql, peer.instanceId, err.failure, now());
      } else if (err instanceof PeerUnavailable) {
        await recordAvailability(sql, peer.instanceId, false, now());
      }
      log.warn(`pull of ${peer.instanceId}: ${err instanceof Error ? err.message : String(err)}`);
      const asked = err instanceof PeerUnavailable ? err.retryAfterSec : 0;
      return Math.max(asked, backoffSec(this.#failures)) * 1000 * (1 + this.#random() / 4);
    }
  }

  /** A failed renewal, walk or history read delays only its own next attempt. */
  async #retryLater(peer: PeerRecord, key: string, error: unknown, grant?: HeldGrant) {
    if (error instanceof Interrupted) return;
    if (
      !(
        error instanceof PeerUnavailable ||
        error instanceof PeerFault ||
        error instanceof PeerPaced
      )
    )
      throw error;
    const { sql, log, now } = this.deps;
    const previous = this.#backoff.get(key);
    const delivery = error instanceof PeerPaced ? error.delivery : undefined;
    const failures = delivery ? 0 : (previous?.failures ?? 0) + 1;
    const retry = error instanceof PeerFault ? 0 : error.retryAfterSec;
    const wait = retry || backoffSec(failures) * (1 + this.#random() / 4);
    this.#backoff.set(key, { failures, at: this.#clock() + wait * 1000, delivery });
    if (delivery && previous?.delivery !== delivery) {
      const scope = grant
        ? `${grant.source_id} (selection ${grant.selection_hash})`
        : "grant request";
      const line = `${scope} from ${peer.instanceId}: ${error.message}`;
      if (delivery === "delivery-too-large") log.warn(line);
      else log.info(line);
    }
    if (error instanceof PeerFault)
      await recordPeerFailure(sql, peer.instanceId, error.failure, now());
    if (error instanceof PeerUnavailable)
      await recordAvailability(sql, peer.instanceId, false, now());
    if (!(error instanceof PeerPaced)) log.warn(`pull of ${peer.instanceId}: ${error.message}`);
  }

  #random(): number {
    return (this.deps.random ?? Math.random)();
  }

  #clock(): number {
    return Date.parse(this.deps.now());
  }

  /** A separate timer, connection and request budget. A stalled page never owns this turn. */
  async controlRound(peer: PeerRecord, force = false): Promise<void> {
    if (this.#checking || this.#clock() < this.#controlRetry) return;
    const pending = [...this.#work.values()].some((t) => t.controls);
    if (!force && !pending) {
      if (
        this.#due.size === 0
          ? this.#clock() < this.#nextDiscovery
          : ![...this.#due.values()].some((t) => t <= this.#clock())
      )
        return;
    }
    const sql = this.deps.controlSql ?? this.deps.sql;
    this.#checking = true;
    this.#wake = false;
    this.#nextDiscovery = this.#clock() + UNHELD_RETRY_MS;
    try {
      if (await isPeerBlocked(sql, peer.instanceId)) {
        this.#controlRetry = this.#nextDiscovery;
        return;
      }
      const peerVersions = await loadPeerVersions(sql, peer.instanceId);
      if (!peerVersions) {
        this.#controlRetry = this.#nextDiscovery;
        return;
      }
      const ctx: PageContext = {
        sql,
        peerVersions,
        registry: this.deps.registry,
        localInstanceId: this.deps.localInstanceId,
        now: this.deps.now,
      };
      const started = performance.now();
      do {
        const held = await heldGrants(sql, peer.instanceId, { closed: true });
        const refs = new Set(held.map((g) => g.ref));
        for (const ref of this.#due.keys())
          if (!refs.has(ref)) {
            this.#due.delete(ref);
            this.#work.delete(ref);
            this.#invalid.delete(ref);
            this.#urgent.delete(ref);
            this.#backoff.delete(`walk:${ref}`);
            this.#backoff.delete(`events:${ref}`);
          }
        const due = held
          .filter((g) => (this.#due.get(g.ref) ?? 0) <= this.#clock())
          .sort((a, b) => (this.#due.get(a.ref) ?? 0) - (this.#due.get(b.ref) ?? 0));
        if (due.length) await this.#check(ctx, peer, due.slice(0, MAX_CHECKS));
        else if (!(await this.#workOnce(ctx, peer, held, "controls"))) break;
      } while (performance.now() - started < CONTROL_TIMEOUT_MS);
      this.#controlFailures = 0;
    } catch (error) {
      const retry =
        error instanceof PeerPaced || error instanceof PeerUnavailable ? error.retryAfterSec : 0;
      this.#controlFailures++;
      this.#controlRetry =
        this.#clock() + (retry || Math.min(8, 2 ** this.#controlFailures)) * 1000;
      if (retry >= MAX_QUIET_SEC) this.#suspendedUntil = this.#controlRetry;
      // The last answer may be one an earlier process had. A grant without any
      // since it was taken shows nothing, so its time only begins now.
      const unanswered = this.#controlRetry + CONTROL_TIMEOUT_MS - MAX_QUIET_SEC * 1000;
      const suspended = (await heldGrants(sql, peer.instanceId)).filter(
        (g) => (g.checked_at?.getTime() ?? this.#clock()) < unanswered,
      );
      if (suspended.length) {
        this.#renewAt = this.#controlRetry;
        for (const grant of suspended) {
          this.#retryAt.set(grant.selection_hash, this.#controlRetry);
          this.#cancelData(grant.ref);
        }
        await suspendPacedGrants(
          sql,
          peer.instanceId,
          suspended.map((g) => g.ref),
          this.deps.now(),
        );
        this.deps.log.warn(
          `Suspended ${suspended.length} grants of ${peer.instanceId} while controls must wait ${retry || 8} seconds`,
        );
      }
      if (error instanceof PeerUnavailable)
        await recordAvailability(sql, peer.instanceId, false, this.deps.now());
      if (error instanceof PeerFault)
        await recordPeerFailure(sql, peer.instanceId, error.failure, this.deps.now());
      this.deps.log.warn(`control check of ${peer.instanceId}: ${String(error)}`);
    } finally {
      this.#checking = false;
      if (!force && this.#wake) this.deps.wake?.();
    }
  }

  async #run(peer: PeerRecord, peerVersions: readonly string[]): Promise<number> {
    const { sql, registry, localInstanceId, now, implausible } = this.deps;
    const ctx: PageContext = {
      sql,
      registry,
      localInstanceId,
      now,
      peerVersions,
      scheduled: true,
      ...(implausible === undefined ? {} : { implausible }),
    };
    const started = performance.now();
    // Bounded by progress as well as by time: each turn does something that was left to do.
    while (performance.now() - started < ROUND_MS) {
      const held = await heldGrants(sql, peer.instanceId, { closed: true, now: this.deps.now() });
      if (this.#checking) break;
      const now = this.#clock();
      if (now < this.#suspendedUntil) break;
      if (
        this.#started &&
        this.#controlRetry <= now &&
        (held.some((g) => (this.#due.get(g.ref) ?? 0) <= now) ||
          [...this.#work.values()].some((t) => t.controls))
      ) {
        await this.controlRound(peer, true);
        continue;
      }
      if (
        this.#turns.canPrioritize &&
        this.#urgentReady() &&
        (await this.#workOnce(ctx, peer, held, "urgent"))
      ) {
        continue;
      }
      if (now >= this.#askAt(held)) {
        this.#started = true;
        try {
          await this.#askForGrants(ctx, peer);
          this.#backoff.delete("grants");
        } catch (error) {
          await this.#retryLater(peer, "grants", error);
          if (error instanceof PeerPaced && !held.length) return error.retryAfterSec * 1000;
        }
        continue;
      }
      if (!(await this.#workOnce(ctx, peer, held))) break;
    }
    if (!this.#work.size) this.#turns.idle();
    await this.#dispose(peer);
    const held = await heldGrants(sql, peer.instanceId, { closed: true });
    const next = Math.min(
      this.#askAt(held),
      ...held.map((g) => Math.max(this.#due.get(g.ref) ?? 0, this.#controlRetry)),
      ...[...this.#work].map(([ref, todo]) =>
        this.#mayWork(
          todo,
          held.find((g) => g.ref === ref),
        ),
      ),
    );
    return Math.max(this.#checking ? 250 : 0, Math.max(this.#suspendedUntil, next) - this.#clock());
  }

  /** Start one cleanup batch promptly. Periodic upkeep drains any remainder. */
  #disposal = false;
  async #dispose(peer: PeerRecord): Promise<void> {
    if (!this.#disposal) return;
    await reclaimReceived(this.deps.sql, { now: this.deps.now(), origin: peer.instanceId });
    this.#disposal = false;
  }

  /** When to ask for grants: once a day, and sooner while something wanted is not held. */
  #askAt(held: readonly HeldGrant[]): number {
    const active = new Set(held.filter((g) => g.state !== "closed").map((g) => g.selection_hash));
    const lacking = this.wanted
      .map(({ selection }) => selectionHash(selection))
      .filter((hash) => !active.has(hash));
    return Math.max(
      this.#backoff.get("grants")?.at ?? 0,
      Math.min(this.#renewAt, ...lacking.map((hash) => this.#retryAt.get(hash) ?? 0)),
    );
  }

  async #askForGrants(ctx: PageContext, peer: PeerRecord): Promise<void> {
    const wanted = this.wanted.filter(
      ({ selection }) => (this.#retryAt.get(selectionHash(selection)) ?? 0) <= this.#clock(),
    );
    const { restrictedRevision } = await readInstanceRevision(ctx.sql);
    const answer = await this.#ask(
      peer,
      "GrantsAnswer",
      PULL_ROUTES.grants,
      GrantsAnswer.refine(
        (answer) => !grantsMismatch(wanted, answer, ctx.now()),
        "invalid grant decisions",
      ),
      {
        type: "GrantsRequest",
        protocol: PROTOCOL_VERSION,
        origin: peer.instanceId,
        audience: ctx.localInstanceId,
        selections: wanted.map((w) => w.selection),
      },
    );
    if (!answer.ok) throw new PeerFault("schema", "a request for grants was refused as a grant");
    // A control pacing decision may have suspended selections while the request was in flight.
    if (
      this.#suspendedUntil > this.#clock() ||
      wanted.some(
        ({ selection }) => (this.#retryAt.get(selectionHash(selection)) ?? 0) > this.#clock(),
      )
    )
      return;
    this.#pages.allow(answer.value.budget.pages);
    this.#wholeWalks.allow(answer.value.budget.walks);
    const outcomes = await takeGrants(
      ctx,
      peer.instanceId,
      wanted,
      answer.value,
      restrictedRevision,
      this.wanted,
    );
    this.#disposal ||=
      outcomes.some((outcome) => outcome.status === "replaced") ||
      answer.value.results.some((r) => "refused" in r && r.withdrawnThrough !== undefined);
    const now = this.#clock();
    this.#renewAt = now + RENEW_MS;
    // A local revision or history fence can invalidate the whole negotiation.
    if (!outcomes.length)
      for (const { selection } of wanted)
        this.#retryAt.set(selectionHash(selection), now + UNHELD_RETRY_MS);
    for (const outcome of outcomes) {
      this.#say(peer, outcome);
      if ("ref" in outcome) {
        this.#retryAt.delete(outcome.selectionHash);
        if (outcome.status !== "held") this.#due.set(outcome.ref, 0);
      } else {
        const refused =
          outcome.status === "malformed" ||
          (outcome.status === "refused" && outcome.reason !== "not_published");
        this.#retryAt.set(
          outcome.selectionHash,
          now + (refused ? REFUSED_RETRY_MS : UNHELD_RETRY_MS),
        );
      }
    }
  }

  /** Says once what became of a source asked for, and again only when it is something else. */
  #say(peer: PeerRecord, outcome: GrantOutcome): void {
    const what =
      outcome.status === "refused"
        ? `refused (${outcome.reason}): ${outcome.detail}`
        : outcome.status === "conflict"
          ? outcome.reason === "collected_here"
            ? `not read: this instance collects ${outcome.by} itself; choose an origin with federation-admin origin`
            : `not read: it is read from ${outcome.by}`
          : outcome.status === "malformed"
            ? `not read: ${outcome.detail}`
            : "granted";
    const key = `${outcome.source} ${outcome.selectionHash}`;
    if (this.#said.get(key) === what) return;
    this.#said.set(key, what);
    const line = `${outcome.source} of ${peer.instanceId} ${what}`;
    if (what === "granted") this.deps.log.info(line);
    else this.deps.log.warn(line);
  }

  async #check(ctx: PageContext, peer: PeerRecord, grants: HeldGrant[]): Promise<void> {
    const answer = await this.#ask(
      peer,
      "ChecksAnswer",
      PULL_ROUTES.checks,
      ChecksAnswer.refine((answer) => completeChecks(grants, answer), "incomplete checks"),
      checksRequest(ctx, peer.instanceId, grants),
    );
    if (!answer.ok) throw new PeerFault("schema", "a check was refused as a grant");
    const results = new Map(answer.value.results.map((r) => [r.grant, r]));
    const todos = await takeChecks(ctx, grants, answer.value);
    for (const todo of todos) {
      this.#work.set(todo.ref, todo);
      if (todo.grant) this.#renewAt = 0;
      if (todo.walk || todo.events || todo.grant) this.#wake = true;
    }
    const held = new Map(
      (await heldGrants(ctx.sql, peer.instanceId, { closed: true, now: ctx.now() })).map((g) => [
        g.ref,
        g,
      ]),
    );
    for (const grant of grants) {
      const current = held.get(grant.ref);
      const result = results.get(grant.grant_id);
      if (
        current?.state === "current" &&
        result?.status === "changed" &&
        this.#work.get(grant.ref)?.walk
      ) {
        this.#urgent.add(grant.ref);
      }
      if (current?.transferring && result?.status === "unchanged")
        await settleChecked(ctx, current);
      await this.#schedule(ctx, current, result);
    }
    if (this.#urgentReady() && this.#flight) {
      // A slow history page or renewal gets at most one more round trip.
      const flight = this.#flight;
      setTimeout(() => {
        if (this.#flight === flight) flight.abort();
      }, CONTROL_TIMEOUT_MS).unref();
    }
    this.#disposal ||= answer.value.results.some(
      (r) => r.status === "ended" || r.status === "stale",
    );
    for (const grant of grants) {
      const status = results.get(grant.grant_id)?.status;
      if (todos.some((todo) => todo.ref === grant.ref && todo.invalid)) {
        await this.#notKnown(ctx, peer, grant);
      } else if (grant.walk === null && (status === "unchanged" || status === "changed")) {
        this.#invalid.delete(grant.ref);
      }
    }
  }

  /**
   * A publisher that does not know its own notes of a walk has the grant read
   * whole, at once the first time. One that never knows them would have that
   * done for ever, so it is a fault then, and each time waits longer.
   */
  async #notKnown(ctx: PageContext, peer: PeerRecord, grant: HeldGrant): Promise<void> {
    const times = (this.#invalid.get(grant.ref) ?? 0) + 1;
    this.#invalid.set(grant.ref, times);
    if (times === 1) return;
    await recordPeerFailure(ctx.sql, peer.instanceId, "schema", ctx.now());
    this.deps.log.warn(
      `${peer.instanceId} did not know what it gave out for ${grant.source_id}, ${times} times in a row: ` +
        "the source is read whole each time, and ever later",
    );
    const todo = this.#work.get(grant.ref);
    this.#work.delete(grant.ref);
    this.#urgent.delete(grant.ref);
    if (todo?.controls || todo?.events) this.#work.set(grant.ref, { ...todo, walk: false });
    this.#due.set(grant.ref, this.#clock() + Math.min(MAX_QUIET_SEC, backoffSec(times)) * 1000);
  }

  async #schedule(
    ctx: PageContext,
    grant: HeldGrant | undefined,
    result?: CheckResult,
  ): Promise<void> {
    if (grant === undefined) return;
    const now = this.#clock();
    if (grant.state === "closed") {
      this.#cancelData(grant.ref);
      this.#due.set(grant.ref, now + MAX_QUIET_SEC * 1000);
      return;
    }
    const clock = grantClock(grant);
    if (grant.state === "pending" && result?.evidence) {
      clock.polledAt = Date.parse(result.evidence.polledAt);
      clock.pollStartedAt = result.evidence.pollStartedAt
        ? Date.parse(result.evidence.pollStartedAt)
        : null;
      clock.cadenceSec = result.evidence.cadenceSec;
    }
    const next = nextCheck(clock, now);
    const changing = result?.status === "changed" || needsCurrentWalk(grant);
    const fits = changing
      ? canRepair(grant, Math.max(now, this.#mayTake("walk", grant)))
      : canServe(grant, now);
    if (!fits && grant.state === "current") {
      if (await releaseUnserviceable(ctx.sql, grant, ctx.now())) this.#released(grant);
      else this.#due.set(grant.ref, 0);
      return;
    }
    this.#due.set(
      grant.ref,
      Math.min(next.at + this.#random() * next.jitterSec * 1000, now + QUIET_CHECK_SEC * 1000),
    );
  }

  #cancelData(ref: number) {
    this.#urgent.delete(ref);
    const todo = this.#work.get(ref);
    if (todo?.controls) this.#work.set(ref, { ...todo, walk: false, events: false });
    else this.#work.delete(ref);
    this.#backoff.delete(`walk:${ref}`);
    this.#backoff.delete(`events:${ref}`);
  }

  /** A walk waiting on delivery must not interrupt a sibling or shorten its timeout. */
  #urgentReady(): boolean {
    if (!this.#urgent.size) return false;
    const now = this.#clock();
    for (const ref of this.#urgent) {
      const delay = this.#backoff.get(`walk:${ref}`);
      if (!delay?.delivery || delay.at <= now) return true;
    }
    return false;
  }

  #released(grant: HeldGrant) {
    const reason =
      grant.walk?.overlapSince === undefined
        ? "its confirmation deadline cannot survive one lost answer"
        : "overlapping changes could not be covered in time";
    const line = `${grant.source_id} of ${grant.origin} was released because ${reason}`;
    if (this.#said.get(`deadline ${grant.ref}`) !== line) this.deps.log.warn(line);
    this.#said.set(`deadline ${grant.ref}`, line);
    this.#cancelData(grant.ref);
    this.#retryAt.set(grant.selection_hash, this.#clock() + REFUSED_RETRY_MS);
    this.#due.set(grant.ref, this.#clock() + MAX_QUIET_SEC * 1000);
  }

  /** When a step for a grant may be taken: erasures at once, pages as the peer's budget lets them. */
  #mayTake(step: "controls" | "walk" | "events", grant: HeldGrant | undefined): number {
    if (step === "controls") return this.#controlRetry;
    if (grant === undefined || grant.state === "closed") return 0;
    return Math.max(
      this.#pages.next(),
      this.#backoff.get(`${step}:${grant.ref}`)?.at ?? 0,
      step === "walk" && beginsWhole(grant) ? this.#wholeWalks.next() : 0,
    );
  }

  /** When something of what is left to do for a grant may be done. */
  #mayWork(todo: Due, grant: HeldGrant | undefined): number {
    if (todo.controls) return this.#controlRetry;
    if (grant && grant.controls_pending !== false) return Infinity;
    const steps = (["walk", "events"] as const).filter((step) => todo[step]);
    return Math.min(...steps.map((step) => this.#mayTake(step, grant)));
  }

  /** Does the most urgent thing left that may be done now; false when there is none. */
  async #workOnce(
    ctx: PageContext,
    peer: PeerRecord,
    held: HeldGrant[],
    mode: "data" | "controls" | "urgent" = "data",
  ): Promise<boolean> {
    const steps =
      mode === "controls"
        ? (["controls"] as const)
        : mode === "urgent"
          ? (["walk"] as const)
          : this.#turns.steps();
    const byRef = new Map(held.map((grant) => [grant.ref, grant]));
    const deadline = (ref: number) => {
      const grant = byRef.get(ref);
      return grant ? (grantClock(grant).deadline ?? Infinity) : Infinity;
    };
    for (const step of steps) {
      const refs = [...this.#work.keys()];
      const order =
        step === "controls"
          ? refs
          : mode === "urgent"
            ? refs.filter((ref) => this.#urgent.has(ref)).sort((a, b) => deadline(a) - deadline(b))
            : this.#turns.order(step, refs);
      for (const ref of order) {
        const todo = this.#work.get(ref);
        if (!todo?.[step]) continue;
        const grant = byRef.get(ref);
        if (step !== "controls" && (todo.controls || (grant && grant.controls_pending !== false)))
          continue;
        const mayTake = this.#mayTake(step, grant);
        if (
          step === "walk" &&
          grant?.state === "current" &&
          !canRepair(grant, Math.max(this.#clock(), mayTake))
        ) {
          if (await releaseUnserviceable(ctx.sql, grant, ctx.now())) this.#released(grant);
          return true;
        }
        if (mayTake > this.#clock()) continue;
        // A failed or interrupted request also used its turn.
        if (mode === "urgent") this.#turns.priority(ref);
        else if (step !== "controls") this.#turns.ordinary(step, ref);
        const key = `${step}:${ref}`;
        let more: boolean;
        try {
          more =
            grant !== undefined &&
            (step === "controls"
              ? await this.#controls(ctx, peer, grant)
              : grant.state === "closed"
                ? false
                : step === "walk"
                  ? await this.#page(ctx, peer, grant)
                  : await this.#events(ctx, peer, grant));
          this.#backoff.delete(key);
        } catch (error) {
          if (step === "controls") throw error;
          await this.#retryLater(peer, key, error, grant);
          return true;
        }
        // An independent check may have scheduled fresh work during this request.
        if (this.#work.get(ref) !== todo) return true;
        // Moved behind the others, so grants take turns.
        this.#work.delete(ref);
        if (step === "walk" && !more) this.#urgent.delete(ref);
        const rest = { ...todo, [step]: more };
        if (rest.controls || rest.walk || rest.events) this.#work.set(ref, rest);
        return true;
      }
    }
    return false;
  }

  async #controls(ctx: PageContext, peer: PeerRecord, grant: HeldGrant): Promise<boolean> {
    const request = controlsRequest(ctx, grant);
    const answer = await this.#ask(
      peer,
      "ControlsPage",
      PULL_ROUTES.controls,
      ControlsPage,
      request,
    );
    if (!answer.ok) return this.#refused(ctx, peer, grant, answer.refusal);
    // Keep dedicated control turns independent of both a saturated data
    // pool and a slow disposal. The service resumes queued work every second.
    const landed = await landControlsPage(ctx, grant, request, answer.value, {
      deferDisposal: this.deps.controlSql !== undefined,
    });
    if (landed.status === "malformed") throw new PeerFault("schema", landed.reason);
    if (landed.status === "landed" && landed.erased > 0) {
      this.deps.log.info(
        `${peer.instanceId} erased ${landed.erased} known ids of ${grant.source_id}`,
      );
    }
    return landed.status === "landed" && answer.value.more;
  }

  async #page(ctx: PageContext, peer: PeerRecord, grant: HeldGrant): Promise<boolean> {
    const next = await nextPageRequest(ctx, grant);
    if (next === undefined) return false;
    if (beginsWhole(next.grant)) this.#wholeWalks.note(this.#clock());
    const answer = await this.#askPage(
      peer,
      "CurrentPage",
      PULL_ROUTES.current,
      CurrentPage.refine((page) => answersNames(next.request, page), "unexpected named answers"),
      next.request,
    );
    if (answer === undefined) return true;
    if (!answer.ok) return this.#refused(ctx, peer, next.grant, answer.refusal);
    const landed = await landCurrentPage(ctx, next.grant, next.request, answer.value);
    if (landed.status === "malformed") throw new PeerFault("schema", landed.reason);
    if (landed.status === "stale") return false;
    if (landed.released) {
      this.#released(grant);
      return false;
    }
    const [first] = landed.refused;
    if (first !== undefined) {
      await recordPeerFailure(ctx.sql, peer.instanceId, "schema", ctx.now(), landed.refused.length);
      this.deps.log.warn(
        `${landed.refused.length} records of ${grant.source_id} of ${peer.instanceId} not taken, ` +
          `among them ${first.id}: ${first.reason}`,
      );
    }
    if (landed.withheld > 0) {
      this.deps.log.warn(
        `${landed.withheld} records of ${grant.source_id} of ${peer.instanceId} are too large for it to send`,
      );
    }
    if (first !== undefined || landed.withheld > 0) return false;
    if (!landed.done) return true;
    const held = await heldGrants(ctx.sql, peer.instanceId, { now: ctx.now() });
    // A push can overtake a sibling whose walk already finished this round.
    // Check it now, preserving any outstanding page, backoff or control work.
    for (const sibling of held) {
      if (
        sibling.ref !== grant.ref &&
        sibling.state === "current" &&
        sibling.walk === null &&
        needsCurrentWalk(sibling) &&
        !this.#work.get(sibling.ref)?.walk
      )
        this.#due.set(sibling.ref, 0);
    }
    const done = held.find((g) => g.ref === grant.ref);
    // Resolve known changes and missing positions before scheduling another quiet check.
    if (done && needsCurrentWalk(done)) return true;
    await this.#schedule(ctx, done);
    return false;
  }

  async #events(ctx: PageContext, peer: PeerRecord, grant: HeldGrant): Promise<boolean> {
    if (!grant.keep_events) return false;
    const request: EventsRequest = {
      type: "EventsRequest",
      protocol: PROTOCOL_VERSION,
      origin: grant.origin,
      audience: ctx.localInstanceId,
      grant: grant.grant_id,
      generation: grant.generation,
      epoch: grant.epoch,
      ...(grant.event_version === null || grant.event_ordinal === null
        ? {}
        : { after: { version: grant.event_version, ordinal: grant.event_ordinal } }),
    };
    const answer = await this.#askPage(peer, "EventsPage", PULL_ROUTES.events, EventsPage, request);
    if (answer === undefined) return true;
    if (!answer.ok) return this.#refused(ctx, peer, grant, answer.refusal);
    const landed = await landEventsPage(ctx, grant, request, answer.value);
    if (landed.status === "malformed") throw new PeerFault("schema", landed.reason);
    if (landed.status === "landed" && landed.gaps > 0) {
      this.deps.log.warn(
        `${grant.source_id} of ${peer.instanceId} has ${landed.gaps} gaps in its events here`,
      );
    }
    return landed.status === "landed" && answer.value.more;
  }

  /** Acts on a grant the peer does not answer under any more: the next check says the rest. */
  async #refused(
    ctx: PageContext,
    peer: PeerRecord,
    grant: HeldGrant,
    refusal: GrantRefusal,
  ): Promise<false> {
    if (refusal.grant !== grant.grant_id) {
      throw new PeerFault("schema", "a refusal names another grant");
    }
    const after = await takeRefusal(ctx, grant, refusal);
    this.#disposal = true;
    this.#due.set(grant.ref, refusal.status === "pending" ? this.#clock() + 60_000 : 0);
    if (after === "ask") this.#renewAt = 0;
    if (refusal.status === "invalid") await this.#notKnown(ctx, peer, grant);
    return false;
  }

  /** Asks for a page; undefined when the peer asked for pages later, which holds them back and nothing else. */
  async #askPage<T extends Enveloped>(
    peer: PeerRecord,
    type: keyof typeof MESSAGE_MAX_BYTES,
    path: string,
    schema: Schema<T>,
    message: unknown,
  ): Promise<Answered<T> | undefined> {
    this.#pages.note(this.#clock());
    try {
      return await this.#ask(peer, type, path, schema, message, [429, 503]);
    } catch (err) {
      // A smaller sibling can still fit. Only a page lane or rate limit
      // holds every page back. Delivery delays go to the individual step.
      if (!(err instanceof PeerPaced) || err.delivery) throw err;
      this.#pages.hold(this.#clock() + err.retryAfterSec * 1000);
      return undefined;
    }
  }

  /**
   * Sends a signed message and returns the peer's signed answer, or its
   * refusal. An answer of a status in `paced` only asks for patience. Whatever
   * the answer, its history is taken before anything else of it: a later one
   * voids what was asked for under the one before, this answer included.
   */
  async #ask<T extends Enveloped>(
    peer: PeerRecord,
    type: keyof typeof MESSAGE_MAX_BYTES,
    path: string,
    schema: Schema<T>,
    message: unknown,
    paced: readonly number[] = [429],
  ): Promise<Answered<T>> {
    const control = type === "ChecksAnswer" || type === "ControlsPage";
    const sql = control ? (this.deps.controlSql ?? this.deps.sql) : this.deps.sql;
    const key = await this.deps.signingKey(sql);
    if (key === undefined) throw new Error("this instance has no active signing key");
    let res: Response;
    let body: Uint8Array;
    let sent: Awaited<ReturnType<typeof signedPeerRequest>>["request"];
    const flight = new AbortController();
    if (!control) this.#flight = flight;
    const timeout = control || this.#urgentReady() ? CONTROL_TIMEOUT_MS : ANSWER_TIMEOUT_MS;
    try {
      ({ response: res, request: sent } = await signedPeerRequest(
        control ? (this.deps.controlFetch ?? this.deps.fetchImpl) : this.deps.fetchImpl,
        key,
        "POST",
        peerRouteUrl(peer, path),
        message,
        AbortSignal.any([flight.signal, AbortSignal.timeout(timeout)]),
      ));
      body = await readCapped(res, MESSAGE_MAX_BYTES[type]);
    } catch (err) {
      if (err instanceof PeerFault) throw err;
      if (flight.signal.aborted) throw new Interrupted();
      throw new PeerUnavailable(`it could not be reached: ${String(err)}`);
    } finally {
      if (this.#flight === flight) this.#flight = undefined;
    }
    if (paced.includes(res.status)) {
      // Transport hints only. They cannot change grant standing or advance a cursor.
      const reason = !control && res.status === 429 && res.headers.get(FEDERATION_REASON_HEADER);
      if (reason === "delivery-too-large") {
        const action =
          type === "GrantsAnswer" ? "Request fewer selections" : "Narrow this selection";
        throw new PeerPaced(
          `${path} exceeds the publisher's full daily limit. ${action} or ask the publisher to raise peer-egress.`,
          REFUSED_RETRY_MS / 1000,
          reason,
        );
      }
      if (reason === "delivery-day-spent")
        throw new PeerPaced(
          `${path} exceeds the remaining delivery budget until midnight UTC`,
          retryAfterOf(res),
          reason,
        );
      throw new PeerPaced(`it asked to retry later (${res.status})`, retryAfterOf(res));
    }
    if (res.status === 503) {
      throw new PeerUnavailable("it asked to retry later (503)", retryAfterOf(res));
    }
    if (res.status !== 200 && res.status !== 409) {
      const said = Buffer.from(body.subarray(0, 300)).toString("utf8");
      throw new PeerUnavailable(`it answered ${res.status} at ${path}: ${said}`);
    }
    const signed = { status: res.status, headers: res.headers, body };
    if (!(await verifyPeerResponse(peer, signed, sent, this.deps.nonceStore))) {
      throw new PeerFault("signature", `the answer at ${path} does not carry the peer's signature`);
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.from(body).toString("utf8"));
    } catch {
      throw new PeerFault("schema", `the answer at ${path} is not ${FEDERATION_JSON}`);
    }
    if (res.status === 409 && (type === "GrantsAnswer" || type === "ChecksAnswer"))
      throw new PeerFault("schema", "a batch request cannot be refused as one grant");
    const parsed = (res.status === 409 ? (GrantRefusal as Schema<Enveloped>) : schema).safeParse(
      value,
    );
    if (!parsed.success) {
      throw new PeerFault(
        "schema",
        `the answer at ${path} is malformed: ${parsed.error.message.slice(0, 300)}`,
      );
    }
    const about: Enveloped = parsed.data;
    if (about.origin !== peer.instanceId || about.audience !== this.deps.localInstanceId) {
      throw new PeerFault("schema", `the answer at ${path} is between two other instances`);
    }
    if (await takeHistory(sql, peer.instanceId, about.history, this.deps.now())) {
      this.deps.log.warn(
        `${peer.instanceId} answers from a new history: what was read of the one before is deleted and read anew`,
      );
      this.#renewAt = 0;
      this.#disposal = true;
    }
    return res.status === 409
      ? { ok: false, refusal: about as GrantRefusal }
      : { ok: true, value: parsed.data as T };
  }
}
