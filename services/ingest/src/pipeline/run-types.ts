import { coreLog, type RawTier } from "@openconditions/core/server";
import type { UnlicensedSource } from "@openconditions/importer-contract";
import type {
  CatalogFeed,
  CredentialValues,
  FeedEndpoint,
  FetchGuardOptions,
  FetchState,
  HeldPayload,
  ImpersonationClient,
  KeptItems,
  LookupFn,
  OAuthGrants,
  ProviderAccounts,
  SkipCounts,
} from "@openconditions/ingest-framework";
import {
  endpointFetch,
  guardedFetch,
  guardOptionsFromEnv,
  holdPayload,
  makeAuthorizedFetch,
  NO_CREDENTIALS,
} from "@openconditions/ingest-framework";
import type { MapMatchClient } from "@openconditions/openlr";
import { createResolverClient } from "@openconditions/openlr";
import type postgres from "postgres";
import type { WorkAuthority } from "../authority/lease.js";
import type { Refusal, WorkPermit } from "../authority/permit.js";
import type { Work } from "../authority/work.js";
import { NoRoom, type StorageGuard } from "../capacity/guard.js";
import type { HoldReason } from "../capacity/reservations.js";
import type { CredentialSource } from "../credentials/source.js";
import { slotOf } from "../domains.js";
import { feedErrorMessage } from "../feed-error.js";
import type { Compiled } from "../importers/decode.js";
import type { ImporterRunner } from "../importers/runner.js";
import { WorkTurn, type WorkTurnOptions } from "../importers/work-turn.js";
import type { RawArchive } from "../raw/archive.js";
import type { CachePacing } from "./cache-pacing.js";
import type { Heard, StatesHeard } from "./heard.js";
import type { MessageWindow } from "./message-window.js";
import type { PollSteps } from "./poll-steps.js";
import type { PollIdentity, WriteModel } from "./publish.js";
import { dataRoles, PARTS, partRenewal, pollTickSec, standsSec } from "./roles.js";
import type { SessionPublication } from "./session.js";
import type { SourcePollOutcome, SourceStatusUpdate } from "./source-status.js";

export { dataRoles, fetchOrder, liveChangesBase, liveRoles, pollTickSec } from "./roles.js";

export type Sql = postgres.Sql;

export interface RunResult {
  /**
   * Records actually written this cycle: new, changed and restored situations
   * of an event feed; new, changed and restored sites and situations and new
   * readings of a flow feed (an unchanged one counts toward neither). 0 for an
   * unchanged/304 poll and for every swallowed failure below — not the size of
   * the parsed set.
   */
  count: number;
  durationMs: number;
  /**
   * What the parser left unread this cycle, by reason: records dropped (no
   * coordinate geometry, an unknown type, a malformed record, an unsupported
   * version) and enumerated values it could not map. Absent when nothing was
   * skipped. Surfaced per feed in `GET /feeds/status` so a source silently
   * losing its records is visible rather than looking like a healthy, quiet feed.
   */
  skipped?: SkipCounts;
  /**
   * Set when the run swallowed a genuine failure (site-table cold failure,
   * streaming-flow error, or fetch error) rather than throwing. Absent for a
   * successful poll, including an unchanged (304/interval-gated) poll — that
   * is a successful no-op, not a failure. Callers that need "did this run
   * actually succeed" (e.g. the scheduler's status recording) must check
   * this field, not just whether the call threw.
   */
  error?: string;
  /**
   * Set when no endpoint was due, so nothing was fetched and no attempt opened:
   * not a poll, and not to be recorded as one.
   */
  notDue?: true;
  /**
   * Set when nothing began: the work was not admitted. The feed waits for its
   * next tick, or for a restart where its definition or approval moved on.
   */
  refused?: Refusal;
  /** Set when the poll lost its authority on the way: it changed nothing, and its attempt says so. */
  superseded?: true;
  /**
   * Set when there was no room for what the poll fetched, `bytes` of it if its size was
   * the reason: none of it is kept, and it is fetched again once there is.
   */
  held?: { bytes: number; reason: HoldReason };
  outcome?: SourcePollOutcome;
  activeEvents?: number;
  inserted?: number;
  updated?: number;
  deleted?: number;
  rejected?: number;
  /**
   * Readings of a flow feed kept as history in an hour or day the rollup had
   * already closed: they never reach it. Absent when none.
   */
  pastRollup?: number;
  /** Of a partial publication, the endpoints that were accepted without the rest. */
  acceptedEndpoints?: readonly string[];
  /** Readings a features poll did not state, kept while that shrink is unconfirmed. Absent when none. */
  withheld?: number;
  /**
   * Per-run source-record accounting for a complete-snapshot source. Bounded
   * counts only — never record ids as metric labels and never record bodies.
   * Counted from the reconciled selected versions, so a record served by two
   * partitions is counted once. The restriction counts are of the effects the
   * written situations carry: vehicle-specific rules and their issue codes.
   */
  snapshot?: {
    inputCount: number;
    uniqueCount: number;
    accepted: number;
    terminal: number;
    unlocatable: number;
    duplicates: number;
    restrictionFacts: number;
    restrictionIssues: Record<string, number>;
  };
}

/** What every request of admitted work passes, whichever client sends it, and what ends it from outside. */
export type WorkEgress = Pick<Work, "gate" | "signal"> & Pick<FetchGuardOptions, "metered">;

/** The same for a guard: the gate before each request and the count of what it took. */
export const guardedWork = (egress: WorkEgress | undefined): Partial<FetchGuardOptions> =>
  egress ? { dispatch: egress.gate, ...(egress.metered ? { metered: egress.metered } : {}) } : {};

export interface RunDeps {
  /** The role the poll runs under: it is admitted, sends and commits by it. */
  authority: WorkAuthority;
  /** Aborts when the feed was withdrawn or changed; the poll under way ends without effect. */
  retired?: AbortSignal;
  /** Regular and catch-up polls share the publisher intervals across all workers. */
  scheduled?: true;
  /** Set for admitted work by the poll itself. */
  egress?: WorkEgress;
  fetchState?: FetchState;
  acquisitionCheck?: () => void;
  sql: Sql;
  fetch: typeof fetch;
  now: () => string;
  openlrClient?: MapMatchClient | null;
  /** Where the poll's raw payloads are archived; absent, none are kept. */
  raw?: RawArchive;
  /**
   * Overrides the DNS resolver `guardedFetch` uses to pin egress connections.
   * Left unset in production (the scheduler doesn't set it), so `guardedFetch`
   * falls back to its default real `node:dns` lookup — pinning behavior is
   * unchanged. Tests inject a fake here so a fake `fetch` used to serve
   * fixtures doesn't still require live DNS to resolve the feed host first.
   */
  lookup?: LookupFn;
  /** Replaces the impersonating client of an `impersonate` endpoint; tests only. */
  impersonation?: ImpersonationClient;
  /** The registry records are sealed against and the instance id they are written as. */
  model?: Partial<WriteModel>;
  /** The deployment's settings; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** What the poll goes by: its feed's credentials, read once it was admitted. */
  credentials?: CredentialValues;
  /** Where an admitted poll that was not given them reads them. */
  credentialSource?: CredentialSource;
  /**
   * Ends every wait and every child of the poll. The scheduler gives it for an acquisition
   * of hours, which a shutdown cancels; the poll itself adds its own end and its deadline.
   */
  signal?: AbortSignal;
  /** Aborts when the scheduler stops: a storage trial under way ends then, and is not spent. */
  stopping?: AbortSignal;
  /** Bind grant reservations and completions to an admitted poll. */
  grantSession?: (permit: WorkPermit) => OAuthGrants;
  /** OAuth2 tokens remembered for this poll only. */
  grants?: OAuthGrants;
  /**
   * What the feed's earlier polls fetched, which the scheduler keeps per feed:
   * with it, a poll fetches only the data roles whose cadence is due and
   * parses the others' latest payloads; without it, every data role is due.
   */
  roles?: RoleState;
  /** Set by the poll itself: from when each data role may be asked ({@link nextRequests}). */
  askedFrom?: Readonly<Record<string, number>>;
  /** The accounts of publishers whose budget or refusal outlives the process; default the database's. */
  accounts?: ProviderAccounts;
  /** Set by the poll itself for a slot paced by its publisher's cache headers. */
  pacing?: CachePacing;
  /** What decodes the payloads; defaults to the process's own runner. */
  importers?: ImporterRunner;
  /** Throws where the instance has no room for what a decode will write; absent, there always is. */
  room?: WorkTurnOptions["room"];
  storage?: StorageGuard;
}

/**
 * A feed's data roles across polls: when each was last fetched, its latest
 * payloads and, for a format that reads live states alone, where they
 * belong. Nothing a parse produced is kept besides that index.
 */
export interface RoleState {
  /** Epoch ms of each role's last fetch. */
  lastFetchedAt: Record<string, number>;
  /** Latest accepted attempt seen per role, independent of later reservations and local availability. */
  acceptedRevision: Record<string, number>;
  /**
   * Each role's latest payloads, kept only for a feed with more than one data
   * role, whose roles fall due apart: a single-role poll holds them all. A
   * large one is kept gzipped and read back only when a poll parses it.
   */
  payloads: Record<string, readonly HeldPayload[]>;
  /**
   * The roles whose latest payloads no poll has accepted yet, since the ones
   * that read them failed: each with the accepted ones they stand in front of, which
   * are what the role's validators speak of, and with what accepts them with their own.
   */
  unaccepted: Record<string, UnacceptedAnswer>;
  /**
   * The URL each held payload came from, same order: where a role that walks
   * another's listings resolves their links.
   */
  urls: Record<string, readonly string[]>;
  /**
   * A per-item role's items kept between polls, by URL: items not asked
   * again while kept, and walked listings and files not asked again while
   * their version stands. Replaced at each fetch by the items it named.
   */
  items: Record<string, KeptItems>;
  /** The roles whose last fetch failed and fell back to a held payload, so an outage warns once. */
  failing: Record<string, true>;
  /**
   * Why a role's latest payloads may not hold every record there is, by role;
   * a role that is not among them came whole. It stands as long as they do.
   */
  incomplete: Record<string, string>;
  /**
   * Each URL's latest answer of a tolerant `urls` role, by role and URL, and
   * when it came: the stand-in for that URL while it fails.
   */
  answers: Record<string, Record<string, { at: number; body: HeldPayload }>>;
  /**
   * The status index of the last full decode that published, for a feed with
   * a live status role, as its reader compiled it: a poll that fetches only
   * live states reads them through it, without the snapshot. `reader` is who
   * built it, and alone may read it (`readerOf`).
   */
  statusIndex?: Compiled & { reader: string };
  /**
   * For a format with whole lists of states: the parse that built the index
   * withheld no reading as a suspected shrink, so the index places every
   * stored one and a list read through it may end those it does not state.
   */
  statusIndexWhole?: boolean;
}

/** One role's payloads, and where each came from. */
export interface RoleAnswer {
  payloads: readonly HeldPayload[];
  urls: readonly string[];
  /** Evidence of missing records belongs to these bytes, even after a failed replacement. */
  incomplete: string | undefined;
}

interface UnacceptedAnswer {
  before: RoleAnswer | undefined;
  accept: (decodedBy: string) => void;
  /** The decodes that failed with it. */
  failures: number;
  /** It is what was accepted before, confirmed and to be published once more. */
  confirmed?: true;
}

/** What a role was last accepted with, which an answer of "not modified" confirms; undefined when nothing of it is held. */
export function acceptedAnswer(roles: RoleState, role: string): RoleAnswer | undefined {
  const waiting = roles.unaccepted[role];
  if (waiting !== undefined) return waiting.before;
  const payloads = roles.payloads[role];
  return payloads && { payloads, urls: roles.urls[role] ?? [], incomplete: roles.incomplete[role] };
}

/** A delta cursor is useful only with the accepted bytes it describes, including a known empty list. */
export function retainedAt(roles: RoleState | undefined, role: string): number | undefined {
  if (!roles?.payloads[role] || roles.unaccepted[role] || roles.incomplete[role] !== undefined)
    return undefined;
  return roles.lastFetchedAt[role];
}

/** Puts a role back to what it was last accepted with. */
export function returnToAccepted(roles: RoleState, role: string): void {
  const before = acceptedAnswer(roles, role);
  delete roles.unaccepted[role];
  if (before?.incomplete === undefined) delete roles.incomplete[role];
  else roles.incomplete[role] = before.incomplete;
  if (before === undefined) {
    delete roles.payloads[role];
    delete roles.urls[role];
  } else {
    roles.payloads[role] = before.payloads;
    roles.urls[role] = before.urls;
  }
}

/**
 * Whether the process keeps the bodies of a feed's answers, since a later poll reads them
 * again beside another endpoint's. What a feed of one endpoint said is in the database.
 */
export const keepsAnswers = (src: CatalogFeed): boolean =>
  src.rawRetention !== "none" &&
  (dataRoles(src).length > 1 || slotOf(src).reparseUnchanged === true);

/** A feed's memory as its polls accepted it, for a process that starts from it. */
export function acceptedRoles(roles: RoleState): RoleState {
  const accepted = {
    ...roles,
    lastFetchedAt: { ...roles.lastFetchedAt },
    payloads: { ...roles.payloads },
    urls: { ...roles.urls },
    incomplete: { ...roles.incomplete },
    unaccepted: { ...roles.unaccepted },
  };
  for (const role of Object.keys(roles.unaccepted)) {
    returnToAccepted(accepted, role);
    // One that never was accepted was never answered either, as far as the next one knows.
    if (accepted.payloads[role] === undefined) delete accepted.lastFetchedAt[role];
  }
  return accepted;
}

/** A poll as admitted work, whose attempt a status update or its publication closes. */
export interface PollAttempt extends Work {
  id: number;
  at: string;
}

/** Archive destination and metadata for a poll's raw payloads. */
export interface RawCaptureTarget {
  archive: RawArchive;
  meta: {
    sourceId: string;
    fetchId: number;
    fetchedAt: Date;
    tier: RawTier;
    permit: WorkPermit;
  };
}

/** Mutable status metadata carried across fetch, parse and finish stages of one attempt. */
export interface AttemptStatusState {
  payloadHashes?: string[];
  sourceClockNetworkValidated: boolean;
}

/** Records an end without a publication. Without what it heard of now, nothing is renewed by it. */
export type RecordStatus = (
  update: Omit<SourceStatusUpdate, "heard">,
  states?: Exclude<StatesHeard, "withheld">,
) => Promise<void>;

/** What the poll's last stages share once its payloads are parsed. */
export interface PollContext {
  window?: MessageWindow;
  src: CatalogFeed;
  deps: RunDeps;
  attempt: PollAttempt;
  start: number;
  steps: PollSteps;
  recordStatus: RecordStatus;
  identity: PollIdentity;
  /** Takes over what the poll's end accepted. */
  acceptFetch?: (heard: Heard) => void;
  /** A data role failed and its held payload stood in; shown on the attempt's status. */
  warning?: string;
  /** The sources whose records the decode left out for their licence, where it read their licences. */
  unlicensedSources?: readonly UnlicensedSource[];
  /**
   * Why the payloads may not hold every record there is: then nothing ends by
   * being absent from them (`completeness.ts`).
   */
  incomplete?: string;
  /** Every data role's states are in the parse: none was left out. */
  statesComplete: boolean;
  /** What the poll heard of what is current (`confirmingRoles`): what it confirms goes by this alone. */
  states: StatesAsked;
  /** The role the offers are read from is not in the parse: the stored ones stand while valid. */
  offersLeftOut: boolean;
  /** Answers of earlier polls are read again, for the sweep ended what they said. */
  reread?: boolean;
  atomicCandidate: boolean;
  /**
   * Goes on without the answer that is held back (`why`), with what was accepted of its
   * endpoint before, where others of the poll say how things stand; undefined where none does.
   */
  goOn?: (why: string) => Promise<RunResult> | undefined;
  /** What the publication commits besides its records, where its reader builds on a state. */
  session?: SessionPublication;
}

export function createRoleState(): RoleState {
  return {
    lastFetchedAt: {},
    acceptedRevision: {},
    payloads: {},
    unaccepted: {},
    urls: {},
    items: {},
    failing: {},
    incomplete: {},
    answers: {},
  };
}

/**
 * The fetch every egress of a feed goes through: guarded at one seam
 * (validate URL and DNS, re-check each redirect hop, cap size and time) and
 * authorized with the feed's credentials on top. The guard pins the socket to
 * the validated IP via an undici dispatcher, which only undici's fetch
 * honours, so `deps.fetch` must be undici's fetch in production. Tests inject
 * a fake fetch that serves fixtures and ignores the dispatcher. `role` names
 * the endpoint whose limits apply.
 */
export function feedFetch(
  src: CatalogFeed,
  deps: {
    fetch: typeof fetch;
    lookup?: LookupFn;
    credentials?: CredentialValues;
    grants?: OAuthGrants;
    egress?: WorkEgress;
  },
  role?: string,
): typeof fetch {
  const endpoint = role === undefined ? undefined : src.endpoints[role];
  const guarded = guardedFeedFetch(deps, endpoint);
  return makeAuthorizedFetch(
    src,
    endpoint ? endpointFetch(guarded, endpoint, src.rawRetention) : guarded,
    deps.credentials ?? NO_CREDENTIALS,
    Date.now,
    deps.grants,
    endpoint,
  );
}

/**
 * The guarded fetch without any credential. `fetchEndpoint` takes this one and
 * authorizes it itself, so a followed URL never receives the feed's
 * authorization. An endpoint's `timeoutSec` lengthens the operator's
 * `OPENCONDITIONS_FETCH_TIMEOUT_MS` for a publisher known to be slower; it
 * never shortens it, and its `maxResponseBytes` only tightens the operator's
 * limit. Every request of admitted work passes its gate, and ends with it, but for one that
 * spends a login's refresh token: once it was let go it has its own time
 * (`withConnection`).
 */
export function guardedFeedFetch(
  deps: { fetch: typeof fetch; lookup?: LookupFn; egress?: WorkEgress },
  { timeoutSec, maxResponseBytes }: Pick<FeedEndpoint, "timeoutSec" | "maxResponseBytes"> = {},
): typeof fetch {
  const opts = { ...guardOptionsFromEnv(), ...guardedWork(deps.egress) };
  if (maxResponseBytes !== undefined) opts.maxBytes = Math.min(opts.maxBytes, maxResponseBytes);
  if (timeoutSec !== undefined) opts.timeoutMs = Math.max(opts.timeoutMs, timeoutSec * 1000);
  const guarded = guardedFetch(deps.fetch, opts, {}, deps.lookup);
  const ended = deps.egress?.signal;
  if (ended === undefined) return guarded;
  return ((input, init) => {
    const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return guarded(input, { ...init, signal: own ? AbortSignal.any([own, ended]) : ended });
  }) as typeof fetch;
}

/** Whose turn a feed's work takes: the registry's it was found in, or its own. */
export const turnGroup = (src: Pick<CatalogFeed, "id" | "parentSourceId">): string =>
  src.parentSourceId ?? src.id;

/** The turn of a poll's decode and write, whose wait for it counts as the step `gate`. */
export const pollTurn = (
  src: CatalogFeed,
  { room }: Pick<RunDeps, "room">,
  steps: PollSteps,
): WorkTurn =>
  new WorkTurn(src.id, { group: turnGroup(src), room, onBegin: () => steps.lap("gate") });

/** What one poll heard of the roles that state what is current. */
export interface StatesAsked {
  /** Each of them it asked has answered, and it asked one at least: only then is what is stored confirmed. */
  confirmed: boolean;
  /** One it asked failed as a whole, and the decode reads what it said at an earlier poll. */
  standIn: boolean;
}

/** Copies what is known of one role's answers from one memory to another. */
export function copyRole(to: RoleState, from: RoleState, role: string): void {
  const copy = <T>(into: Record<string, T>, of: Readonly<Record<string, T>>) => {
    if (of[role] === undefined) delete into[role];
    else into[role] = of[role];
  };
  copy(to.lastFetchedAt, from.lastFetchedAt);
  copy(to.acceptedRevision, from.acceptedRevision);
  copy(to.payloads, from.payloads);
  copy(to.urls, from.urls);
  copy(to.items, from.items);
  copy(to.answers, from.answers);
  copy(to.incomplete, from.incomplete);
  copy(to.failing, from.failing);
}

/** How much sooner than another tick one may fire: a timer's own lateness, and nothing an interval could be cut by. */
const TICK_JITTER_MS = 10_000;

export const tickAllowanceMs = (src: CatalogFeed) =>
  Math.min(pollTickSec(src.cadenceSec) * 500, TICK_JITTER_MS);

/** The longest an endpoint is left alone while an answer of it is missing. */
const LOST_ANSWER_SEC = 3600;

/**
 * The seconds from one request of an endpoint to its next. An interval is spent by an
 * answer that was accepted, and while the process has it. One that was lost with a process,
 * its volume or its worker is asked for again after an hour at most, or a feed would wait a
 * month for a monthly file.
 */
export const askedAgainSec = (cadenceSec: number, held: boolean): number =>
  held ? cadenceSec : Math.min(cadenceSec, LOST_ANSWER_SEC);

/**
 * After how long a feed asks again for an answer its process lacks. No poll may do without
 * it, so it has to be back before the first part of the feed lapses, whenever the process
 * started: half of the time that part stands is left for the next tick, a long poll and a
 * request that fails. That is a quarter of an hour at the least, since nothing stands for
 * less than half an hour. A process that starts over and over asks no more often than that.
 */
export function lostAnswerSec(src: CatalogFeed): number {
  const renewal = partRenewal(src);
  const stands = PARTS.map((part) => standsSec(part, renewal[part]));
  return Math.min(LOST_ANSWER_SEC, Math.min(...stands) / 2);
}

/**
 * The seconds after `failures` requests in a row that nothing was accepted from: refused, cut
 * short, unreadable, without room, or asked by a process that ended. It is the feed's next
 * tick at first and doubles from there up to an hour, whether or not an older answer is
 * still in use.
 */
const triedAgainSec = (src: CatalogFeed, failures: number): number =>
  Math.min(LOST_ANSWER_SEC, pollTickSec(src.cadenceSec) * 2 ** (failures - 1));

/** What of a feed's requests the database knows, whichever process sent them. */
export interface RequestsSpent {
  /** Epoch ms of each role's last request. */
  requested?: Readonly<Record<string, number>>;
  /** How many requests of a role nothing was accepted from, since the last that something was. */
  unanswered?: Readonly<Record<string, number>>;
  /** When a declared daily limit that is used up renews. */
  spentUntil?: number;
}

/** From when each data role may be asked, in epoch ms; one that was never asked has no entry. */
export function nextRequests(
  src: CatalogFeed,
  roles: RoleState,
  { requested = {}, unanswered = {}, spentUntil = 0 }: RequestsSpent,
): Record<string, number> {
  const next: Record<string, number> = {};
  const lostSec = lostAnswerSec(src);
  for (const role of dataRoles(src)) {
    const answeredAt = roles.lastFetchedAt[role];
    const failures = unanswered[role] ?? 0;
    const last = Math.max(answeredAt ?? 0, requested[role] ?? 0);
    const again =
      failures > 0
        ? triedAgainSec(src, failures)
        : answeredAt === undefined
          ? lostSec
          : Number.POSITIVE_INFINITY;
    const wait = Math.min(src.endpoints[role]?.cadenceSec ?? 0, again);
    if (last > 0) next[role] = last + wait * 1000;
    // An interval that is over is asked as ever, and refused where nothing is left for today.
    const early = failures > 0 || answeredAt === undefined;
    if (early && spentUntil > (next[role] ?? 0)) next[role] = spentUntil;
  }
  return next;
}

/**
 * The data roles due this poll. A cron tick fires a little after its slot, now
 * more and now less, so a role counts as due that much early: the roles on the
 * feed's own cadence are due every tick, and a slower role on the first tick at
 * which its cadence has ended, or sooner where its answer is missing
 * ({@link nextRequests}). No setting makes one due sooner.
 */
export function rolesDue(
  src: CatalogFeed,
  roles: RoleState | undefined,
  now: number,
  pacing?: CachePacing,
  spent: RequestsSpent = {},
): string[] {
  if (!roles) return dataRoles(src);
  // Fetched by a clock that was ahead: the interval counts from now on.
  for (const [role, at] of Object.entries(roles.lastFetchedAt)) {
    if (at > now) roles.lastFetchedAt[role] = now;
  }
  const next = nextRequests(src, roles, spent);
  const due = dataRoles(src).filter((role) => (next[role] ?? 0) <= now + tickAllowanceMs(src));
  const ready = due.filter(
    (role) => pacing?.ready(src.endpoints[role]?.urls ?? [], Date.now()) !== false,
  );
  // Of one of which nothing may be kept a poll asks for everything, and so not before all of it is due.
  return src.rawRetention === "none" && ready.length < dataRoles(src).length ? [] : ready;
}

/**
 * Creates a map-match client from OPENLR_RESOLVER_URL if the env var is set.
 * Returns null when the variable is absent or empty.
 */
export function createOpenlrClient(): MapMatchClient | null {
  const url = process.env["OPENLR_RESOLVER_URL"] || undefined;
  if (!url) return null;
  return createResolverClient(url);
}

/** Keeps a role's payloads between polls, gzipped when large. */
export const holdAll = (buffers: readonly Buffer[]): Promise<HeldPayload[]> =>
  Promise.all(buffers.map(holdPayload));

/**
 * Logs and records a fetch, stream or parse stage failure, preserving last-good
 * publication. One for want of room is no failure of the feed: it is held.
 */
export async function failAttemptStage(
  stage: "fetch" | "stream" | "parse",
  src: CatalogFeed,
  credentials: CredentialValues,
  start: number,
  recordStatus: RecordStatus,
  err: unknown,
): Promise<RunResult> {
  const error = feedErrorMessage(src, err, credentials);
  coreLog.error(`[ingest] ${stage} failed for source ${src.id}:`, error);
  const held =
    err instanceof NoRoom
      ? { held: { bytes: err.bytes, reason: err.reason }, outcome: "held" as const }
      : {};
  await recordStatus({
    freshnessWindowSec: src.freshnessWindowSec,
    outcome: held.outcome ?? "error",
    ...(held.held ? { held: held.held.reason } : {}),
    error,
  });
  return { count: 0, durationMs: Date.now() - start, error, ...held };
}
