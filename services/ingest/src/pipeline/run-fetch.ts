import { coreLog } from "@openconditions/core/server";
import { type Facts, type SlotDescriptor, slotFacts } from "@openconditions/importer-contract";
import type {
  BulletinMessage,
  CatalogFeed,
  CredentialValues,
  PayloadDigest,
  ReceivedResponse,
} from "@openconditions/ingest-framework";
import {
  fetchEndpoint,
  heldBuffer,
  heldBuffers,
  holdPages,
  holdPayload,
} from "@openconditions/ingest-framework";
import { answerKeys } from "../acquisition/execution.js";
import { beginTransfer, type Spent } from "../authority/spent.js";
import { domainOf } from "../domains.js";
import { feedErrorMessage } from "../feed-error.js";
import { interpretWith } from "../importers/auxiliary.js";
import { listGeneration } from "../importers/generation.js";
import type { ImporterRunner } from "../importers/runner.js";
import { plannedRole } from "./planned-role.js";
import { scheduledRequests } from "./poll-schedule.js";
import { confirmingRoles, vouchingRoles } from "./roles.js";
import {
  type AttemptStatusState,
  acceptedAnswer,
  dataRoles,
  fetchOrder,
  guardedFeedFetch,
  holdAll,
  keepsAnswers,
  liveRoles,
  type RawCaptureTarget,
  type RecordStatus,
  type RoleState,
  type RunDeps,
  type RunResult,
  retainedAt,
  returnToAccepted,
  type StatesAsked,
} from "./run-types.js";
import type { SweptParts } from "./source-status.js";

/** How far before the last answer a role of changes asks from. */
const CHANGES_OVERLAP_MS = 60_000;

export interface FetchRolesInput {
  spent?: Spent;
  src: CatalogFeed;
  slot: SlotDescriptor;
  deps: RunDeps;
  importers: ImporterRunner;
  /** Who would read the answers now (`readerOf`). */
  reader: string;
  credentials: CredentialValues;
  due: readonly string[];
  attemptAt: string;
  start: number;
  httpDeadline: number;
  /** What the decode is told of the fetch: completed here. */
  facts: Facts;
  feedCapture?: RawCaptureTarget;
  statusState: AttemptStatusState;
  /** What the sweep ended since it was last published. */
  swept?: SweptParts;
  recordStatus: RecordStatus;
  failFetch: (err: unknown) => Promise<RunResult>;
}

interface FetchedRoles {
  status: "fetched";
  fetched: string[];
  fresh: Record<string, readonly Buffer[]>;
  keptRoles?: RoleState;
  /**
   * Keeps what these endpoints answered, or all of them, as the base of the next poll, with
   * its validators and as read by `decodedBy` (`readerOf`).
   */
  acceptFetch: (decodedBy: string, answered?: readonly string[]) => void;
  warning?: string;
  /** Why the payloads the poll decodes may not hold every record there is. */
  incomplete?: string;
  /** Whether the poll can end readings that it no longer reports. */
  statesComplete: boolean;
  /** The roles of which a URL did not answer, its held answer standing in for it or not. */
  stoodIn: ReadonlySet<string>;
  /** When each payload the poll decodes was given, by role and in their order, where it was at an earlier poll. */
  answeredAt: Readonly<Record<string, readonly (string | undefined)[]>>;
  /** What it heard of what is current. */
  states: StatesAsked;
  /** A role the offers are read from holds no payload: the parse cannot state them. */
  offersLeftOut: boolean;
  /** What the sweep ended is confirmed: everything held is read again, whatever came. */
  reread: boolean;
  /** The messages of a rolling bulletin the poll acquired. */
  bulletin?: readonly BulletinMessage[];
  /** What its publisher lists besides and nobody reads. */
  bulletinLacks?: string;
}

const evidenceOf = (payloads: readonly PayloadDigest[]) =>
  payloads.map((payload) => ({ ...payload }));

export type FetchRolesOutcome = { status: "done"; result: RunResult } | FetchedRoles;

function retainedInputs(src: CatalogFeed, roles: RoleState | undefined, polledAt: number) {
  const keptRoles = roles !== undefined && keepsAnswers(src) ? roles : undefined;
  // A payload older than its endpoint allows is not held at all: the role
  // that needs it to stand in has failed with nothing to show.
  const outlived = (role: string) => {
    const maxAge = src.endpoints[role]?.maxPayloadAgeSec;
    if (maxAge === undefined) return false;
    const fetchedAt = keptRoles?.lastFetchedAt[role];
    return fetchedAt === undefined || polledAt - fetchedAt > maxAge * 1000;
  };

  const holdsPayload = (role: string) => {
    if (keptRoles === undefined || keptRoles.payloads[role] === undefined) return false;
    if (!outlived(role)) return true;
    delete keptRoles.payloads[role];
    delete keptRoles.urls[role];
    // It is missing from here on, and asked for again like any lost answer.
    delete keptRoles.lastFetchedAt[role];
    return false;
  };

  return { keptRoles, holdsPayload };
}

/**
 * When each payload a poll decodes was given, where that was before it: of a role that failed
 * or was not asked, and of a URL that failed while others of its role answered. Changes that
 * add up and details kept item by item have no one time.
 */
function earlierAnswers(
  src: CatalogFeed,
  slot: SlotDescriptor,
  roles: RoleState | undefined,
  fresh: Readonly<Record<string, readonly string[]>>,
  polledAt: number,
): FetchedRoles["answeredAt"] {
  const earlier = (role: string) =>
    (fresh[role] ?? roles?.urls[role] ?? []).map((url) => {
      const at = roles?.answers[role]?.[url]?.at ?? roles?.lastFetchedAt[role];
      return at === undefined || at >= polledAt ? undefined : new Date(at).toISOString();
    });
  return Object.fromEntries(
    dataRoles(src)
      .filter((role) => !slot.roles[role]?.accumulatesSince && !src.endpoints[role]?.each)
      .map((role) => [role, earlier(role)] as const)
      .filter(([, times]) => times.some((at) => at !== undefined)),
  );
}

const missing = (askedFrom: number | undefined) =>
  "no retained answer available until the next permitted poll" +
  (askedFrom === undefined ? "" : `, from ${new Date(askedFrom).toISOString()}`);

/**
 * What a poll of `due` cannot do without and may not ask for yet, if there is anything:
 * an endpoint whose answer is not at hand. Names it and when it may be asked, of several
 * the one that comes last.
 */
export function waitingForInput(
  src: CatalogFeed,
  slot: SlotDescriptor,
  roles: RoleState | undefined,
  due: readonly string[],
  polledAt: number,
  askedFrom: Readonly<Record<string, number>> = {},
): string | undefined {
  const { holdsPayload } = retainedInputs(src, roles, polledAt);
  const needed = dataRoles(src).filter(
    (role) =>
      !due.includes(role) &&
      !holdsPayload(role) &&
      // Without optional data a poll goes on and warns of it.
      (slot.roles[role]?.required !== false ||
        due.some((name) => src.endpoints[name]?.each?.role === role)),
  );
  const [last] = needed.sort((a, b) => (askedFrom[b] ?? 0) - (askedFrom[a] ?? 0));
  if (last === undefined) return undefined;
  return `${last}: ${missing(askedFrom[last])}`;
}

/** The roles whose answers say that what the sweep ended still stands. */
function sweptRoles(src: CatalogFeed, swept: SweptParts): Set<string> {
  return new Set([
    ...(swept.records ? vouchingRoles(src, "records") : []),
    ...(swept.offers ? vouchingRoles(src, "offers") : []),
  ]);
}

/**
 * Fetches every due data role for a non-streaming feed, managing held payloads,
 * tolerant URL stand-ins, per-item caches, raw archive capture, and partial or
 * unchanged short-circuits.
 */
export async function fetchDataRoles(input: FetchRolesInput): Promise<FetchRolesOutcome> {
  const {
    src,
    slot,
    deps,
    importers,
    reader,
    credentials,
    due,
    attemptAt,
    start,
    httpDeadline,
    facts,
    feedCapture,
    statusState,
    recordStatus,
    failFetch,
  } = input;

  const updates = slotFacts(slot).update.roles;
  // Every due data role is fetched; a role not due this poll (or answering
  // 304) contributes the payloads of its latest fetch.
  const fresh: Record<string, readonly Buffer[]> = {};
  /** The URL of each fresh payload, same order. */
  const freshUrls: Record<string, readonly string[]> = {};
  const accepts = new Map<string, (decodedBy: string) => void>();
  /** An unchanged answer was last read another way than now: the held payloads are decoded again. */
  let unread = false;
  const awaited = sweptRoles(src, input.swept ?? {});
  const { keptRoles, holdsPayload } = retainedInputs(src, deps.roles, Date.parse(attemptAt));
  // A due role that failed while its latest payload is held: the poll goes on
  // with that payload, and the role is due again at the next tick or soon after
  // (`nextRequests`), however long its interval is.
  const warnings: string[] = [];
  /** Why this poll's answers may not hold every record there is, by role; its status says so too. */
  const incomplete: Record<string, string> = {};
  /** Whether a role only describes what others list: without it they say as much. */
  const beside = (role: string) => slot.roles[role]?.beside === true;
  const doubt = (role: string, why: string) => {
    incomplete[role] = incomplete[role] === undefined ? why : `${incomplete[role]}; ${why}`;
    const so = beside(role)
      ? "is not whole, and no record depends on it"
      : "may lack records, so nothing ends by being absent";
    coreLog.warn(`[ingest] ${src.id}: ${role} ${so}: ${why}`, { feed: src.id, role });
  };
  /** The lists of several URLs of which not every one answered this poll. */
  const stoodIn = new Set<string>();
  /** What is still held of a role of which no URL answered: it stands in, and is no answer of this poll. */
  const heldByUrl = new Map<string, { buffers: readonly Buffer[]; urls: readonly string[] }>();
  let statesComplete = true;
  let bulletin: readonly BulletinMessage[] | undefined;
  let bulletinLacks: string | undefined;
  const polledAt = Date.parse(attemptAt);

  /**
   * The instant a role of changes (`changesSince`) asks from: the later of
   * its previous answer's poll and its snapshot's, else this poll's (the
   * snapshot is fetched first), less a minute for the publisher's clock and
   * a change it records while answering.
   */
  const changesSince = (role: string): number | undefined => {
    if (src.endpoints[role]?.changesSince === undefined) return undefined;
    const snapshot = slot.roles[role]?.accumulatesSince;
    if (!snapshot) return (deps.roles?.lastFetchedAt[role] ?? polledAt) - CHANGES_OVERLAP_MS;
    const base = holdsPayload(snapshot) ? retainedAt(keptRoles, snapshot) : undefined;
    if (deps.scheduled && base === undefined && !renewed.has(snapshot)) {
      // Even a surviving change cursor cannot replace a lost snapshot.
      throw new Error(`${role}: no retained ${snapshot} answer for changes`);
    }
    const changes = holdsPayload(role) ? retainedAt(keptRoles, role) : undefined;
    const covered = base === undefined ? polledAt : Math.max(base, changes ?? base);
    return covered - CHANGES_OVERLAP_MS;
  };

  /**
   * A tolerant `urls` role is a union of independent answers (one country's
   * warnings each): every URL's latest answer is held, and one that fails is
   * stood in for by its held answer while that is no older than the
   * endpoint allows. Past that the URL contributes nothing, its records
   * leave, and the others still publish as a complete set. Of a URL that never
   * answered since the service started nobody knows what it lists, so nothing
   * ends until it does. Returns the
   * role's payloads with the stand-ins, or undefined for any other role.
   */
  const withHeldAnswers = async (
    role: string,
    buffers: readonly Buffer[],
    urls: readonly string[],
    failedUrls: readonly string[],
    absentUrls: readonly string[] = [],
  ): Promise<{ buffers: Buffer[]; urls: string[] } | undefined> => {
    const endpoint = src.endpoints[role];
    if (
      deps.roles === undefined ||
      src.rawRetention === "none" ||
      endpoint?.fanout !== "tolerant" ||
      endpoint.urls === undefined ||
      endpoint.each !== undefined
    ) {
      return undefined;
    }
    const answers = deps.roles.answers[role] ?? {};
    deps.roles.answers[role] = answers;
    // A URL no longer asked (yesterday's date in it) leaves with its answer.
    const asked = new Set([...urls, ...failedUrls]);
    for (const url of Object.keys(answers)) if (!asked.has(url)) delete answers[url];
    for (const [i, url] of urls.entries()) {
      const buffer = buffers[i];
      if (buffer !== undefined) answers[url] = { at: polledAt, body: await holdPayload(buffer) };
    }
    const maxAge = endpoint.maxPayloadAgeSec;
    const out = { buffers: [...buffers], urls: [...urls] };
    let gone = 0;
    let unheard = 0;
    for (const url of failedUrls) {
      const held = answers[url];
      if (held !== undefined && (maxAge === undefined || polledAt - held.at <= maxAge * 1000)) {
        out.buffers.push(await heldBuffer(held.body));
        out.urls.push(url);
      } else {
        // One too old to stand in stays, as the sign that what it held may end.
        if (held === undefined && !absentUrls.includes(url)) unheard++;
        gone++;
      }
    }
    if (failedUrls.length > 0) {
      stoodIn.add(role);
      const note = `${failedUrls.length}/${asked.size} URLs failed, ${failedUrls.length - gone} held answers stood in, ${gone} left out`;
      warnings.push(`${role}: ${note}`);
      coreLog.warn(`[ingest] ${src.id}: ${role}: ${note}`, { feed: src.id, role });
    }
    if (unheard > 0) doubt(role, `${unheard} of ${asked.size} URLs have not answered yet`);
    return out;
  };

  const fallBack = (role: string, reason: string) => {
    warnings.push(`${role}: ${reason} (held payload used)`);
    if (deps.roles && !deps.roles.failing[role]) {
      deps.roles.failing[role] = true;
      coreLog.warn(`[ingest] ${src.id}: ${role} failed, using its held payload: ${reason}`, {
        feed: src.id,
        role,
      });
    }
  };

  /** Records responses as this poll's, and archives them until the scheduler shuts down. */
  const recordHeldOver = async (responses: readonly ReceivedResponse[]) => {
    statusState.payloadHashes = [
      ...(statusState.payloadHashes ?? []),
      ...responses.map(({ payload }) => payload.sha256),
    ];
    if (!feedCapture) return;
    for (const { payload, body } of responses) {
      if (deps.signal?.aborted) return;
      await feedCapture.archive.capture({ ...feedCapture.meta, url: payload.url }, body, payload);
    }
  };

  function leftOut(role: string, reason: string) {
    const spec = slot.roles[role];
    // A missing price file has no bearing on availability. Some roles supply both.
    if ((!spec?.offers && !spec?.beside) || spec.status) statesComplete = false;
    // What a role of states or offers lacks is known; any other may have placed or named a record.
    if (!spec?.offers && !spec?.status) doubt(role, `${reason} (left out)`);
    else warnings.push(`${role}: ${reason} (left out)`);
  }

  // The roles whose fetch failed: a role of changes failing past its
  // window has missed some, and its snapshot falls due again.
  const failed = new Map<string, unknown>();
  /** The roles the network answered this poll, fetched or not modified. */
  const renewed = new Set<string>();
  /** Counts an endpoint as not answered: its held payload stands in, or the poll lacks it. */
  const goOnWithout = (role: string, why: string) => {
    failed.set(role, new Error(why));
    if (holdsPayload(role)) fallBack(role, why);
    else leftOut(role, why);
  };

  try {
    if (deps.scheduled) {
      // Required inputs were checked before acquisition. Note any missing optional parts.
      for (const role of dataRoles(src)) {
        if (!due.includes(role) && !holdsPayload(role))
          leftOut(role, missing(deps.askedFrom?.[role]));
      }
    }
    for (const role of fetchOrder(src, due)) {
      let result: Awaited<ReturnType<typeof fetchEndpoint>>;
      try {
        // A per-item role reads the ids of its source role: this poll's
        // payload when the source was fetched, else the source's held one;
        // with neither, fetchEndpoint fails the role.
        const eachRole = src.endpoints[role]?.each?.role;
        const heldSource = eachRole === undefined ? undefined : deps.roles?.payloads[eachRole];
        const eachSource =
          eachRole === undefined
            ? undefined
            : (fresh[eachRole] ?? (heldSource ? await heldBuffers(heldSource) : undefined));
        const eachSourceUrls =
          eachRole === undefined
            ? undefined
            : fresh[eachRole] !== undefined
              ? freshUrls[eachRole]
              : deps.roles?.urls[eachRole];
        const kept = deps.roles?.items[role];
        const since = changesSince(role);
        const scheduled = scheduledRequests(deps, src, [role]);
        const transport = guardedFeedFetch(scheduled, src.endpoints[role]);
        const received =
          deps.roles && input.spent ? beginTransfer(input.spent, src, role) : undefined;
        const holdsAnswer =
          keptRoles !== undefined && acceptedAnswer(keptRoles, role) !== undefined;
        result = await fetchEndpoint(
          src,
          role,
          deps.pacing?.wrap(transport, httpDeadline) ?? transport,
          {
            slot,
            ...(deps.accounts ? { accounts: deps.accounts } : {}),
            readIndex: (index, fetchedAt) =>
              listGeneration(importers, src, index, fetchedAt, deps.signal),
            state: deps.fetchState,
            requestKey: answerKeys(src)[role],
            // What the sweep ended cannot be written again from "not modified" alone.
            forceBody: input.spent?.storage?.forceBody || (awaited.size > 0 && !holdsAnswer),
            reader,
            holdsAnswer,
            decodesHeld: keptRoles !== undefined,
            resolvers: domainOf(src).resolvers,
            interpret: interpretWith(importers, deps.signal),
            planned: plannedRole(importers, facts),
            ...(deps.signal ? { signal: deps.signal } : {}),
            onHeldOver: recordHeldOver,
            credentials,
            ...(deps.grants ? { grants: deps.grants } : {}),
            at: polledAt,
            ...(since !== undefined ? { since } : {}),
            changes: updates[role] === "changes",
            ...(eachSource ? { eachSource } : {}),
            ...(eachSourceUrls ? { eachSourceUrls } : {}),
            ...(kept ? { kept } : {}),
            ...(deps.impersonation ? { impersonation: deps.impersonation } : {}),
          },
        );
        // An HTTP success can still leave an incomplete snapshot. Keep its
        // cost with failed work until we have a complete endpoint transfer.
        if (
          result.status === "not-modified" ||
          (result.status === "fetched" && result.incomplete === undefined)
        )
          received?.();
      } catch (err) {
        deps.acquisitionCheck?.();
        const reason = feedErrorMessage(src, err, credentials);
        failed.set(role, err);
        // A tolerant `urls` role whose every URL failed stands in URL by URL,
        // each held answer judged by its own age: the role's held copy may
        // carry answers older than the poll that kept it.
        const byUrl = await withHeldAnswers(
          role,
          [],
          [],
          Object.keys(deps.roles?.answers[role] ?? {}),
        );
        if (byUrl !== undefined && byUrl.buffers.length > 0) {
          heldByUrl.set(role, byUrl);
          fallBack(role, reason);
          continue;
        }
        if (byUrl === undefined && holdsPayload(role)) {
          fallBack(role, reason);
          continue;
        }
        // An optional role that never answered: the poll goes on without it.
        if (slot.roles[role]?.required !== false) throw err;
        leftOut(role, reason);
        coreLog.warn(`[ingest] ${src.id}: optional ${role} failed, left out: ${reason}`, {
          feed: src.id,
          role,
        });
        continue;
      }

      // A per-item role's items are details of the records its source role
      // lists, not partitions of one snapshot: the items that answered are
      // this poll's payload, and the role is not asked again before its
      // cadence. A held copy would only be older, and a poll that ended here
      // would fetch every item again each tick and, holding nothing after a
      // restart, publish nothing until every item answered at once. A walk's
      // files are no such details but the snapshot itself: a subtree it
      // could not list is missing records, and its partial result stands
      // like any partial snapshot.
      const each = src.endpoints[role]?.each;
      const eachPartial =
        result.status === "partial" && each !== undefined && each.links === undefined;
      // A tolerant `urls` role completed by its URLs' held answers is a
      // complete set, published like a fetched one.
      let completed = false;
      if (result.status === "fetched" || result.status === "partial") {
        const merged = await withHeldAnswers(
          role,
          result.buffers,
          result.urls,
          result.failedUrls ?? [],
          result.absentUrls,
        );
        if (merged !== undefined && result.status === "partial") {
          result = { ...result, ...merged };
          completed = true;
        }
      }
      // The walk's kept items are renewed even when its snapshot is refused:
      // they are the publisher's answers, and the next poll builds on them.
      if (src.rawRetention !== "none" && result.status === "partial" && deps.roles && result.kept) {
        deps.roles.items[role] = result.kept;
      }
      if (result.status === "partial" && eachPartial) {
        const { failed: failedCount, total } = result.partitions;
        doubt(role, `${failedCount}/${total} items failed (left out)`);
      }
      // A doubtful answer is none: it cannot replace a held snapshot, reset its changes,
      // supply validators or renew anything. The others of the poll go on without it.
      const doubtful =
        result.status === "partial" && !eachPartial && !completed
          ? `partial snapshot: ${result.partitions.failed}/${result.partitions.total} partitions failed`
          : result.status === "fetched" && src.endpoints[role]?.pagination
            ? result.incomplete
            : undefined;
      if (doubtful !== undefined && result.status === "partial" && holdsPayload(role)) {
        goOnWithout(role, doubtful);
        continue;
      }
      if (result.status === "fetched" || result.status === "partial") {
        bulletin = result.messages ?? bulletin;
        bulletinLacks = result.lacks ?? bulletinLacks;
        statusState.payloadHashes = [
          ...(statusState.payloadHashes ?? []),
          ...result.payloads.map((p) => p.sha256),
        ];
        if (feedCapture) {
          // The responses as received: an archive, not its entries; an
          // item asked this poll, not one kept from an earlier one.
          const responses = result.responses ?? result.buffers;
          for (const [i, payload] of result.payloads.entries()) {
            const response = responses[i];
            if (response !== undefined) {
              await feedCapture.archive.capture(
                { ...feedCapture.meta, url: payload.url },
                response,
                payload,
              );
            }
          }
        }
        // The items kept are the role's own cache of the publisher's
        // answers, renewed whatever becomes of this poll.
        if (src.rawRetention !== "none" && deps.roles && result.kept)
          deps.roles.items[role] = result.kept;
      }
      if (result.status === "no-endpoint") {
        await recordStatus({
          freshnessWindowSec: src.freshnessWindowSec,
          outcome: "missing_configuration",
          attemptAt,
          networkValidated: false,
          durationMs: Date.now() - start,
        });
        return {
          status: "done",
          result: { count: 0, durationMs: Date.now() - start, outcome: "missing_configuration" },
        };
      }
      if (doubtful !== undefined) {
        if (holdsPayload(role) || slot.roles[role]?.required === false) {
          goOnWithout(role, doubtful);
          continue;
        }
        const error =
          result.status === "partial"
            ? `${doubtful} — preserving last-good publication`
            : `${role}: ${doubtful}`;
        coreLog.warn(`[ingest] ${src.id}: ${error}`);
        await recordStatus({
          freshnessWindowSec: src.freshnessWindowSec,
          outcome: "partial",
          attemptAt,
          networkValidated: false,
          durationMs: Date.now() - start,
          ...("partitions" in result ? { partitions: result.partitions } : {}),
          error,
        });
        return {
          status: "done",
          result: { count: 0, durationMs: Date.now() - start, outcome: "partial", error },
        };
      }
      if (result.status === "not-modified") {
        // It is the accepted answer that still stands, whatever came after it and failed.
        if (keptRoles?.unaccepted[role]) returnToAccepted(keptRoles, role);
        // Its publisher said so now, of each address it was given at.
        const answers = deps.roles?.answers[role] ?? {};
        for (const [url, held] of Object.entries(answers)) answers[url] = { ...held, at: polledAt };
        if (result.unread) {
          unread = true;
          accepts.set(role, result.unread.accept);
        }
      }
      if (result.status === "fetched") {
        if (result.publicationExpiresAt !== undefined)
          facts.publicationExpiresAt = result.publicationExpiresAt;
        accepts.set(role, result.accept);
      }
      if (result.status === "fetched" || result.status === "partial") {
        fresh[role] = result.buffers;
        freshUrls[role] = result.urls;
        if (result.incomplete !== undefined) doubt(role, result.incomplete);
        if (slot.facts?.payloadEvidence) {
          facts.payloadEvidence = { ...facts.payloadEvidence, [role]: evidenceOf(result.payloads) };
        }
      }
      renewed.add(role);
    }

    for (const [role, error] of failed) {
      const spec = slot.roles[role];
      const since = spec?.accumulatesSince;
      if (since === undefined) continue;
      if (renewed.has(since)) {
        // A new list would discard the changes accumulated since the old
        // one. Do not advance past a failed catch-up in the same poll.
        if (
          src.endpoints[role]?.changesSince &&
          src.endpoints[since]?.pagination &&
          deps.roles?.lastFetchedAt[since] !== undefined
        ) {
          // The old list goes on with the changes it has, and only it waits for them.
          if (!holdsPayload(since)) throw error;
          renewed.delete(since);
          accepts.delete(since);
          delete fresh[since];
          delete freshUrls[since];
          goOnWithout(since, `its ${role} failed`);
        }
        continue;
      }
      // A role that asks for the changes since its last answer misses none
      // however long it fails.
      if (src.endpoints[role]?.changesSince !== undefined) continue;
      // Failing within the publisher's window loses nothing: the next
      // answer still reaches back to the last one that came, or to the
      // snapshot, which holds every change before it.
      const lastAnswer = deps.roles?.lastFetchedAt[role];
      const lastSnapshot = deps.roles?.lastFetchedAt[since];
      const last =
        lastAnswer === undefined && lastSnapshot === undefined
          ? undefined
          : Math.max(lastAnswer ?? 0, lastSnapshot ?? 0);
      const window = spec?.changesWindowSec;
      if (
        window === undefined ||
        last === undefined ||
        Date.parse(attemptAt) - last > window * 1000
      ) {
        delete deps.roles?.lastFetchedAt[since];
      }
    }

    input.spent?.answered.push(...renewed);

    // Snapshot the changed roles before held copies replace the fresh bodies.
    const fetched = Object.keys(fresh);
    // Whatever left the role without a payload: it failed this poll, or an
    // earlier one and is not due. A role whose payloads may stand in only for
    // so long keeps no offer past that either.
    const offersLeftOut = dataRoles(src).some(
      (role) =>
        slot.roles[role]?.offers === true &&
        fresh[role] === undefined &&
        keptRoles?.payloads[role] === undefined &&
        src.endpoints[role]?.maxPayloadAgeSec === undefined,
    );
    if (keptRoles) {
      // Finish compression before replacing a snapshot or clearing its changes.
      // A cancelled page walk must leave both available for the next poll.
      const prepared: RoleState["payloads"] = {};
      for (const [role, buffers] of Object.entries(fresh)) {
        prepared[role] = src.endpoints[role]?.pagination
          ? await holdPages(buffers, deps.signal)
          : await holdAll(buffers);
      }
      deps.signal?.throwIfAborted();
      const live = liveRoles(src);
      // The index places the states of the base it was built from, not of this one.
      if (Object.keys(prepared).some((role) => !live.includes(role))) {
        delete keptRoles.statusIndex;
        delete keptRoles.statusIndexWhole;
      }
      // Their validators are accepted with them, and not before.
      for (const role of Object.keys(prepared)) {
        keptRoles.unaccepted[role] = {
          before: acceptedAnswer(keptRoles, role),
          accept: accepts.get(role) ?? (() => {}),
          failures: 0,
        };
        accepts.delete(role);
      }
      for (const [role, spec] of Object.entries(slot.roles)) {
        // A snapshot answered anew (or confirmed unchanged) starts its roles
        // of changes over, failed ones included.
        const since = spec.accumulatesSince;
        if (since !== undefined && renewed.has(since)) {
          keptRoles.payloads[role] = prepared[role] ?? [];
          keptRoles.urls[role] = freshUrls[role] ?? [];
        }
      }
      for (const [role, kept] of Object.entries(prepared)) {
        // A role of changes keeps every answer since its snapshot was fetched.
        const since = slot.roles[role]?.accumulatesSince;
        if (since !== undefined && renewed.has(since)) continue;
        const held = keptRoles.payloads[role] ?? [];
        const urls = freshUrls[role] ?? [];
        keptRoles.payloads[role] = since === undefined ? kept : [...held, ...kept];
        keptRoles.urls[role] =
          since === undefined ? urls : [...(keptRoles.urls[role] ?? []), ...urls];
      }
      // The held copies stand in from here: the fetched bodies are not kept
      // alive while the poll waits for the gate.
      for (const role of fetched) {
        delete fresh[role];
        delete freshUrls[role];
      }
    }

    deps.acquisitionCheck?.();
    // A role counts as fetched once its answer is held: a poll that fails
    // before then leaves it due, or the next polls would parse nothing for it
    // until its cadence came round again.
    if (deps.roles) {
      for (const role of renewed) {
        deps.roles.lastFetchedAt[role] = polledAt;
        delete deps.roles.failing[role];
      }
      // What a fetch says of a role stands for its payloads until the next one.
      for (const role of Object.keys(freshUrls).concat(fetched)) {
        delete deps.roles.incomplete[role];
      }
      for (const [role, why] of Object.entries(incomplete)) {
        if (fetched.includes(role)) deps.roles.incomplete[role] = why;
      }
    }
    // An answer that confirms what the sweep ended is news: what is held of it
    // is published again, and waits for that like a new one if this poll fails.
    const reread = [...awaited].some(
      (role) => renewed.has(role) || keptRoles?.unaccepted[role] !== undefined,
    );
    if (keptRoles) {
      const live = liveRoles(src);
      for (const role of awaited) {
        const before = acceptedAnswer(keptRoles, role);
        if (!renewed.has(role) || live.includes(role) || before === undefined) continue;
        keptRoles.unaccepted[role] ??= {
          before,
          accept: accepts.get(role) ?? (() => {}),
          failures: 0,
          confirmed: true,
        };
        accepts.delete(role);
      }
    }
    const byRole = (doubts: Record<string, string>) =>
      Object.entries(doubts).map(([role, why]) => `${role}: ${why}`);
    const trouble = [...warnings, ...byRole(incomplete)].join("; ");
    if (renewed.size === 0 && trouble !== "") {
      // Every due role failed and its held payload stood in: nothing was
      // validated against the network, so the source's freshness stays as it was.
      const error = trouble;
      await recordStatus({
        freshnessWindowSec: src.freshnessWindowSec,
        outcome: "failed",
        attemptAt,
        networkValidated: false,
        durationMs: Date.now() - start,
        error,
      });
      return {
        status: "done",
        result: { count: 0, durationMs: Date.now() - start, outcome: "failed", error },
      };
    }

    // The others of the poll go on with it, but for an address whose answer is too old by now.
    for (const [role, { buffers, urls }] of heldByUrl) {
      if (!keptRoles) continue;
      keptRoles.payloads[role] = await holdAll(buffers);
      keptRoles.urls[role] = urls;
    }
    const asked = confirmingRoles(src).filter((role) => due.includes(role));
    const states: StatesAsked = {
      confirmed: asked.length > 0 && asked.every((role) => renewed.has(role)),
      standIn: asked.some(
        (role) =>
          failed.has(role) &&
          !fetched.includes(role) &&
          (keptRoles?.payloads[role]?.length ?? 0) > 0,
      ),
    };
    const lacking = Object.entries({ ...keptRoles?.incomplete, ...incomplete });
    const doubts = byRole(Object.fromEntries(lacking.filter(([role]) => !beside(role))));
    const warning = [...warnings, ...byRole(Object.fromEntries(lacking))].join("; ");
    statusState.sourceClockNetworkValidated = renewed.size > 0 && trouble === "";
    if (fetched.length === 0 && !unread && !reread && !slot.sourceClock && !slot.reparseUnchanged) {
      if (!states.confirmed && warnings.length > 0) {
        // The publisher confirmed what there is, and how it stands is not known.
        const error = warnings.join("; ");
        await recordStatus(
          {
            freshnessWindowSec: src.freshnessWindowSec,
            outcome: "failed",
            attemptAt,
            networkValidated: true,
            durationMs: Date.now() - start,
            error,
          },
          slot.coherent ? undefined : "missing",
        );
        return {
          status: "done",
          result: { count: 0, durationMs: Date.now() - start, outcome: "failed", error },
        };
      }
      await recordStatus(
        {
          freshnessWindowSec: src.freshnessWindowSec,
          outcome: "validated_unchanged",
          attemptAt,
          networkValidated: true,
          durationMs: Date.now() - start,
          ...(warning !== "" ? { error: warning } : {}),
        },
        states.confirmed ? "heard" : "missing",
      );
      return {
        status: "done",
        result: { count: 0, durationMs: Date.now() - start, outcome: "validated_unchanged" },
      };
    }

    const acceptFetch = (decodedBy: string, answered?: readonly string[]) => {
      const taken = (role: string) => answered?.includes(role) ?? true;
      for (const [role, accept] of accepts) if (taken(role)) accept(decodedBy);
      // What an earlier poll fetched and failed with has been read now as well.
      for (const [role, { accept }] of Object.entries(keptRoles?.unaccepted ?? {})) {
        if (!taken(role)) continue;
        accept(decodedBy);
        delete keptRoles?.unaccepted[role];
      }
    };
    if (warning !== "" && slot.coherent) throw new Error(`incomplete acquisition: ${warning}`);

    return {
      status: "fetched",
      fetched,
      fresh,
      ...(keptRoles ? { keptRoles } : {}),
      acceptFetch,
      ...(warning !== "" ? { warning } : {}),
      ...(doubts.length > 0 ? { incomplete: doubts.join("; ") } : {}),
      statesComplete,
      stoodIn,
      answeredAt: earlierAnswers(src, slot, deps.roles, freshUrls, polledAt),
      states,
      offersLeftOut,
      reread,
      ...(bulletin !== undefined ? { bulletin } : {}),
      ...(bulletinLacks !== undefined ? { bulletinLacks } : {}),
    };
  } catch (err) {
    return { status: "done", result: await failFetch(err) };
  }
}
