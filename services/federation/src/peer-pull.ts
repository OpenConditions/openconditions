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
  backoffSec,
  type CheckResult,
  ChecksAnswer,
  CONTROL_TIMEOUT_MS,
  ControlsPage,
  CurrentPage,
  checksRequest,
  completeChecks,
  controlsRequest,
  type Due,
  EventsPage,
  type EventsRequest,
  FEDERATION_JSON,
  type GrantOutcome,
  GrantRefusal,
  GrantsAnswer,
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
  nextCheck,
  nextPageRequest,
  type PageContext,
  type PeerRecord,
  PROTOCOL_VERSION,
  peerRouteUrl,
  reclaimReceived,
  recordAvailability,
  recordPeerFailure,
  releaseUnserviceable,
  selectionHash,
  signedPeerRequest,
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

/** Checks and waits are spread by up to this much, so many receivers do not ask at once. */
const JITTER_MS = 2000;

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
}

/** The peer is there and asked to be asked later. */
class PeerPaced extends Error {
  constructor(
    message: string,
    readonly retryAfterSec: number,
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
  /** When grants were last asked for, and how long to leave one not held since. */
  #askedAt = Number.NEGATIVE_INFINITY;
  #retryMs = UNHELD_RETRY_MS;
  #failures = 0;
  #checking = false;
  #controlRetry = 0;
  #controlFailures = 0;
  #nextDiscovery = 0;
  #eventsNext = false;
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
      if (this.#failures > 0) log.info(`${peer.instanceId} answers again`);
      this.#failures = 0;
      if (this.#controlFailures === 0) await recordAvailability(sql, peer.instanceId, true, now());
      return wait;
    } catch (err) {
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
          }
        const due = held
          .filter((g) => (this.#due.get(g.ref) ?? 0) <= this.#clock())
          .sort((a, b) => (this.#due.get(a.ref) ?? 0) - (this.#due.get(b.ref) ?? 0));
        if (due.length) await this.#check(ctx, peer, due.slice(0, MAX_CHECKS));
        else if (!(await this.#workOnce(ctx, peer, held, true))) break;
      } while (performance.now() - started < CONTROL_TIMEOUT_MS);
      this.#controlFailures = 0;
    } catch (error) {
      const retry =
        error instanceof PeerPaced || error instanceof PeerUnavailable ? error.retryAfterSec : 0;
      this.#controlFailures++;
      this.#controlRetry =
        this.#clock() + (retry || Math.min(8, 2 ** this.#controlFailures)) * 1000;
      if (error instanceof PeerUnavailable)
        await recordAvailability(sql, peer.instanceId, false, this.deps.now());
      if (error instanceof PeerFault)
        await recordPeerFailure(sql, peer.instanceId, error.failure, this.deps.now());
      this.deps.log.warn(`control check of ${peer.instanceId}: ${String(error)}`);
    } finally {
      this.#checking = false;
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
      ...(implausible === undefined ? {} : { implausible }),
    };
    const started = performance.now();
    // Bounded by progress as well as by time: each turn does something that was left to do.
    while (performance.now() - started < ROUND_MS) {
      const held = await heldGrants(sql, peer.instanceId, { closed: true });
      if (this.#clock() >= this.#askAt(held)) {
        await this.#askForGrants(ctx, peer);
        continue;
      }
      if (this.#checking) break;
      const urgent =
        held.some((g) => (this.#due.get(g.ref) ?? 0) <= this.#clock()) ||
        [...this.#work.values()].some((t) => t.controls);
      if (urgent) {
        if (this.#controlRetry > this.#clock()) break;
        await this.controlRound(peer, true);
        continue;
      }
      if (!(await this.#workOnce(ctx, peer, held))) break;
    }
    await this.#dispose(peer);
    const held = await heldGrants(sql, peer.instanceId, { closed: true });
    const next = Math.min(
      this.#askAt(held),
      this.#clock() + MAX_QUIET_SEC * 1000,
      ...held.map((g) => this.#due.get(g.ref) ?? 0),
      ...[...this.#work].map(([ref, todo]) =>
        this.#mayWork(
          todo,
          held.find((g) => g.ref === ref),
        ),
      ),
    );
    return Math.max(this.#checking ? 250 : 0, Math.max(next, this.#controlRetry) - this.#clock());
  }

  /** Deletes at once what nothing may be kept of: a grant whose rights are gone, or that nobody tells of erasures. */
  #disposal = false;
  async #dispose(peer: PeerRecord): Promise<void> {
    if (!this.#disposal) return;
    await reclaimReceived(this.deps.sql, { now: this.deps.now(), origin: peer.instanceId });
    this.#disposal = false;
  }

  /** When to ask for grants: once a day, and sooner while something wanted is not held. */
  #askAt(held: readonly HeldGrant[]): number {
    const lacking = this.wanted.some(
      ({ selection }) =>
        !held.some(
          (g) =>
            g.state !== "closed" &&
            g.source_id === selection.source &&
            g.selection_hash === selectionHash(selection),
        ),
    );
    return this.#askedAt + (lacking ? this.#retryMs : RENEW_MS);
  }

  async #askForGrants(ctx: PageContext, peer: PeerRecord): Promise<void> {
    const { restrictedRevision } = await readInstanceRevision(ctx.sql);
    const answer = await this.#ask(
      peer,
      "GrantsAnswer",
      PULL_ROUTES.grants,
      GrantsAnswer.refine(
        (answer) => !grantsMismatch(this.wanted, answer, ctx.now()),
        "invalid grant decisions",
      ),
      {
        type: "GrantsRequest",
        protocol: PROTOCOL_VERSION,
        origin: peer.instanceId,
        audience: ctx.localInstanceId,
        selections: this.wanted.map((w) => w.selection),
      },
    );
    if (!answer.ok) throw new PeerFault("schema", "a request for grants was refused as a grant");
    this.#pages.allow(answer.value.budget.pages);
    this.#wholeWalks.allow(answer.value.budget.walks);
    const outcomes = await takeGrants(
      ctx,
      peer.instanceId,
      this.wanted,
      answer.value,
      restrictedRevision,
    );
    this.#disposal ||= answer.value.results.some(
      (r) => "refused" in r && r.withdrawnThrough !== undefined,
    );
    for (const outcome of outcomes) this.#say(peer, outcome);
    this.#askedAt = this.#clock();
    this.#retryMs = outcomes.some(
      (o) => (o.status === "refused" && o.reason !== "not_published") || o.status === "malformed",
    )
      ? REFUSED_RETRY_MS
      : UNHELD_RETRY_MS;
    for (const outcome of outcomes) {
      if ("ref" in outcome && outcome.status !== "held") this.#due.set(outcome.ref, 0);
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
      if (todo.grant) this.#askedAt = Number.NEGATIVE_INFINITY;
    }
    const held = new Map(
      (await heldGrants(ctx.sql, peer.instanceId, { closed: true })).map((g) => [g.ref, g]),
    );
    for (const grant of grants)
      await this.#schedule(ctx, held.get(grant.ref), results.get(grant.grant_id));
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
    if (todo?.controls || todo?.events) this.#work.set(grant.ref, { ...todo, walk: false });
    this.#due.set(grant.ref, this.#clock() + backoffSec(times) * 1000);
  }

  async #schedule(
    ctx: PageContext,
    grant: HeldGrant | undefined,
    result?: CheckResult,
  ): Promise<boolean> {
    if (grant === undefined) return false;
    const now = this.#clock();
    if (grant.state === "closed") {
      this.#due.set(grant.ref, now + MAX_QUIET_SEC * 1000);
      return false;
    }
    const polled = result?.evidence;
    const next = nextCheck(
      {
        polledAt:
          polled == null ? (grant.polled_at?.getTime() ?? null) : Date.parse(polled.polledAt),
        cadenceSec: polled?.cadenceSec ?? grant.cadence_sec,
        deadline: grant.deadline_at?.getTime() ?? null,
        boundary: grant.boundary_at?.getTime() ?? null,
      },
      now,
    );
    if (!next.keepsDeadline && grant.state === "current" && result === undefined) {
      const line = `${grant.source_id} of ${grant.origin} was released because its confirmation deadline cannot survive one lost answer`;
      if (this.#said.get(`deadline ${grant.ref}`) !== line) this.deps.log.warn(line);
      this.#said.set(`deadline ${grant.ref}`, line);
      await releaseUnserviceable(ctx.sql, grant, ctx.now());
      this.#retryMs = REFUSED_RETRY_MS;
      this.#due.set(grant.ref, now + MAX_QUIET_SEC * 1000);
      return false;
    }
    this.#due.set(grant.ref, next.at + this.#random() * JITTER_MS);
    return true;
  }

  /** When a step for a grant may be taken: erasures at once, pages as the peer's budget lets them. */
  #mayTake(step: "controls" | "walk" | "events", grant: HeldGrant | undefined): number {
    if (step === "controls" || grant === undefined || grant.state === "closed") return 0;
    return step === "walk" && beginsWhole(grant)
      ? Math.max(this.#pages.next(), this.#wholeWalks.next())
      : this.#pages.next();
  }

  /** When something of what is left to do for a grant may be done. */
  #mayWork(todo: Due, grant: HeldGrant | undefined): number {
    const steps = (["controls", "walk", "events"] as const).filter((step) => todo[step]);
    return Math.min(...steps.map((step) => this.#mayTake(step, grant)));
  }

  /** Does the most urgent thing left that may be done now; false when there is none. */
  async #workOnce(
    ctx: PageContext,
    peer: PeerRecord,
    held: HeldGrant[],
    controls = false,
  ): Promise<boolean> {
    const steps = controls
      ? (["controls"] as const)
      : this.#eventsNext
        ? (["events", "walk"] as const)
        : (["walk", "events"] as const);
    for (const step of steps) {
      for (const [ref, todo] of this.#work) {
        if (!todo[step]) continue;
        const grant = held.find((g) => g.ref === ref);
        if (this.#mayTake(step, grant) > this.#clock()) continue;
        const more =
          grant !== undefined &&
          (step === "controls"
            ? await this.#controls(ctx, peer, grant)
            : grant.state === "closed"
              ? false
              : step === "walk"
                ? await this.#page(ctx, peer, grant)
                : await this.#events(ctx, peer, grant));
        if (step !== "controls") this.#eventsNext = step === "walk";
        // An independent check may have scheduled fresh work during this request.
        if (this.#work.get(ref) !== todo) return true;
        // Moved behind the others, so grants take turns.
        this.#work.delete(ref);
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
    const landed = await landControlsPage(ctx, grant, request, answer.value);
    if (landed.status === "malformed") throw new PeerFault("schema", landed.reason);
    if (landed.status === "landed" && landed.erased > 0) {
      this.deps.log.info(
        `${peer.instanceId} erased records of ${grant.source_id}: ${landed.erased} rows deleted`,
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
      CurrentPage,
      next.request,
    );
    if (answer === undefined) return true;
    if (!answer.ok) return this.#refused(ctx, peer, next.grant, answer.refusal);
    const landed = await landCurrentPage(ctx, next.grant, next.request, answer.value);
    if (landed.status === "malformed") throw new PeerFault("schema", landed.reason);
    if (landed.status === "stale") return false;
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
    const [done] = (await heldGrants(ctx.sql, peer.instanceId)).filter((g) => g.ref === grant.ref);
    if (!(await this.#schedule(ctx, done))) return false;
    return Object.keys(done?.missing ?? {}).length > 0 || done?.walk != null;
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
    if (after === "ask") this.#askedAt = Number.NEGATIVE_INFINITY;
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
      if (!(err instanceof PeerPaced)) throw err;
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
    try {
      ({ response: res, request: sent } = await signedPeerRequest(
        control ? (this.deps.controlFetch ?? this.deps.fetchImpl) : this.deps.fetchImpl,
        key,
        "POST",
        peerRouteUrl(peer, path),
        message,
        AbortSignal.timeout(control ? CONTROL_TIMEOUT_MS : ANSWER_TIMEOUT_MS),
      ));
      body = await readCapped(res, MESSAGE_MAX_BYTES[type]);
    } catch (err) {
      if (err instanceof PeerFault) throw err;
      throw new PeerUnavailable(`it could not be reached: ${String(err)}`);
    }
    if (paced.includes(res.status)) {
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
      this.#askedAt = Number.NEGATIVE_INFINITY;
      this.#disposal = true;
    }
    return res.status === 409
      ? { ok: false, refusal: about as GrantRefusal }
      : { ok: true, value: parsed.data as T };
  }
}
