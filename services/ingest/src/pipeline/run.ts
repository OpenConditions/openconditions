import { coreLog, type RawTier } from "@openconditions/core/server";
import {
  type Facts,
  plannedBy,
  type SlotDescriptor,
  sessionOf,
  slotFacts,
  slotKey,
} from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  feedSecretValues,
  forgetAnswers,
  NO_CREDENTIALS,
  redactSecrets,
  redactUrl,
} from "@openconditions/ingest-framework";
import { RAW_FORBIDDEN } from "@openconditions/storage";
import { readerOf } from "../acquisition/execution.js";
import { assertPermitted } from "../acquisition/permit.js";
import { admitWorkIn, assertPermit } from "../authority/permit.js";
import { storedAccounts } from "../authority/provider-account.js";
import { beginTransfer, spentBy } from "../authority/spent.js";
import { admit, carryOut } from "../authority/work.js";
import { NoRoom } from "../capacity/guard.js";
import { PollWaits, pollSpace } from "../capacity/poll.js";
import { slotOf } from "../domains.js";
import { feedErrorMessage } from "../feed-error.js";
import { ImporterError } from "../importers/child-process.js";
import { type Compiled, type DecodeResult, importerOf } from "../importers/decode.js";
import { importers as sharedImporters } from "../importers/installed.js";
import { archivingTee, digestOnlyTee, type StreamTeeFactory } from "../raw/stream-tee.js";
import { rawTierFor } from "../raw/tiers.js";
import { acquisitionBudget } from "./acquisition-budget.js";
import { bodyStreamFrom } from "./body-stream.js";
import { cachePacing } from "./cache-pacing.js";
import { withCredentials } from "./credentialed.js";
import { endpointUrls } from "./facts.js";
import { answeredOnly, heardBy, usedAnswers } from "./heard.js";
import type { HeldDocument } from "./held-document.js";
import { fetchStreamedBody, streamFeed } from "./measured-data.js";
import type { MessageWindow } from "./message-window.js";
import { discardReplaced, lastRequests, scheduledRequests } from "./poll-schedule.js";
import { PollSteps } from "./poll-steps.js";
import { loadReference, referenceOutdated } from "./reference.js";
import { fetchDataRoles, waitingForInput } from "./run-fetch.js";
import { finishPoll } from "./run-finish.js";
import { parseAndFinishRoles } from "./run-parse.js";
import {
  type AttemptStatusState,
  copyRole,
  failAttemptStage,
  feedFetch,
  nextRequests,
  type PollAttempt,
  type PollContext,
  pollTurn,
  type RawCaptureTarget,
  type RecordStatus,
  type RoleState,
  type RunDeps,
  type RunResult,
  rolesDue,
  type Sql,
  type StatesAsked,
} from "./run-types.js";
import { runSession } from "./session.js";
import { recordAttempt, type SweptParts, sweptParts, upsertSourceStatus } from "./source-status.js";
import { TRUSTED_CHECKS } from "./trusted-checks.js";

export type { RoleState, RunDeps, RunResult } from "./run-types.js";
export {
  acceptedRoles,
  createOpenlrClient,
  createRoleState,
  dataRoles,
  guardedFeedFetch,
  pollTickSec,
} from "./run-types.js";

/**
 * Runs the full ingest pipeline for one feed source:
 *   1. Load its reference data (site table, station registry) on the
 *      reference endpoints' own cadence.
 *   2. Fetch every data endpoint that is due (gunzip transparently), or
 *      stream the main endpoint when the format reads it as a stream.
 *   3. Decode the latest payloads of every data endpoint into record drafts,
 *      with the reader installed for the feed's format, in a child process.
 *   4. Resolve any OpenLR-only situations via the map-match service.
 *   5. Write the drafts as one complete snapshot: a situations format's
 *      situations, or a measurements format's sites, readings and derived
 *      situations in one transaction.
 *   6. Bind the situations that changed to the segment spine.
 *
 * A feed this instance has not approved is refused before anything else, and
 * so is a poll the database does not admit: its process has to hold its role, the
 * feed to be approved for it as it is read here, and no earlier work of it, nor a
 * request of any, to be under way (`admitWork`). A poll that loses that
 * authority later sends and changes nothing more, in memory included, and closes
 * its attempt as superseded.
 *
 * A poll on which no data endpoint is due (the scheduler's role state says
 * each was fetched within its cadence) does nothing, opens no attempt and
 * returns `notDue`.
 *
 * Feed-downtime safety: if fetching throws, nothing is written and the
 * source's published records are left intact (last-good behavior). The error
 * is logged and the function returns {count:0, durationMs, error} so callers
 * can distinguish a swallowed failure from a genuinely successful (including
 * unchanged/304) poll.
 *
 * The same last-good guarantee also covers a parse that "succeeds" but yields
 * an empty or suspiciously-shrunk fresh set (a hard parse failure, a
 * 200-with-garbage body, a dormant feed resolving zero URLs, an event feed's
 * count collapsing relative to its last successful cycle). Publishing such
 * a set as a complete snapshot would withdraw every missing record.
 *
 * The poll's attempt row is opened before anything is fetched (its id is the
 * fetch id the poll's raw payloads are filed under). A poll that throws
 * closes it as an error on the way out, so no attempt stays `running`.
 */
export async function runSource(src: CatalogFeed, deps: RunDeps): Promise<RunResult> {
  // Before the formats with an acquisition of their own as well.
  assertPermitted(src);
  const slot = slotOf(src);
  // A failed qualification disables a feed: none of its requests may go out then.
  if (src.disabled) {
    return {
      count: 0,
      durationMs: 0,
      outcome: "missing_configuration",
      error: `qualification gate: ${src.disabled.reason}`,
    };
  }
  const accounts = deps.accounts ?? storedAccounts(deps.authority.store);
  const pacing =
    slot.pacing === "cache-lifetime" ? cachePacing(deps.roles ?? src, accounts(src.id)) : undefined;
  await pacing?.restore();
  const attemptAt = deps.now();
  if (src.rawRetention === "none" && deps.roles !== undefined) {
    deps.roles.payloads = {};
    deps.roles.unaccepted = {};
    deps.roles.urls = {};
    deps.roles.items = {};
    deps.roles.incomplete = {};
    deps.roles.answers = {};
  }
  let due = rolesDue(src, deps.roles, Date.parse(attemptAt), pacing);
  let askedFrom: Record<string, number> = {};
  // Only the database knows of a scheduled poll which requests nothing was accepted from.
  if (due.length === 0 && !deps.scheduled) return { count: 0, durationMs: 0, notDue: true };
  const admission = await admit(
    deps.authority,
    (tx, owner, options) =>
      admitWorkIn(
        tx,
        owner,
        { feed: src, purpose: "poll", at: attemptAt },
        {
          ...options,
          async ready() {
            if (!deps.scheduled) return true;
            const last = await lastRequests(tx, src, attemptAt);
            if (deps.roles) {
              // An answer another worker has replaced is no more at hand than a lost one.
              discardReplaced(src, deps.roles, last.accepted, deps.fetchState);
              askedFrom = nextRequests(src, deps.roles, last);
            }
            due = rolesDue(src, deps.roles, Date.parse(attemptAt), pacing, last);
            return due.length > 0;
          },
        },
      ),
    // A feed polled once a day should not lose its day to the last request before a restart.
    {
      withinMs: MAX_ADMISSION_WAIT_MS,
      signal: AbortSignal.any([deps.retired, deps.signal].filter((s) => s !== undefined)),
    },
  );
  if ("refused" in admission) {
    if (admission.refused.reason === "not_due") return { count: 0, durationMs: 0, notDue: true };
    return { count: 0, durationMs: 0, refused: admission.refused };
  }
  const started = Date.now();
  const roles = pollRoles(src, deps.roles);
  let budget: ReturnType<typeof acquisitionBudget> | undefined;
  let space: Awaited<ReturnType<typeof pollSpace>> | undefined;
  try {
    const end = await carryOut(deps, admission.permit, {
      name: src.id,
      ...(deps.retired ? { ends: [deps.retired] } : {}),
      describe: (err) => feedErrorMessage(src, err, deps.credentials ?? NO_CREDENTIALS),
      run: async (work) => {
        try {
          const at = Date.parse(attemptAt);
          const missingInput = (asks: readonly string[]) =>
            deps.scheduled
              ? waitingForInput(src, slot, roles?.candidate, asks, at, askedFrom)
              : undefined;
          if (deps.storage) {
            space = await pollSpace(deps.storage, deps.sql, src, work.permit, {
              due,
              missingInput,
            });
          } else {
            const missing = missingInput(due);
            if (missing) throw new PollWaits("interval", missing);
          }
          const limits = space?.limits ?? src.acquisitionLimits;
          // A process that stops cuts its trial short, and the next one has it instead.
          const ends = [work.signal, deps.signal, space?.trial ? deps.stopping : undefined];
          const signal = AbortSignal.any(ends.filter((s) => s !== undefined));
          if (limits) budget = acquisitionBudget(limits, signal, space?.progress);
          return await runAdmitted(
            src,
            {
              ...deps,
              egress: {
                gate: work.gate,
                signal: work.signal,
                ...(budget ? { metered: budget.metered } : {}),
              },
              ...(space ? { room: space.room } : {}),
              accounts,
              ...(pacing ? { pacing } : {}),
              ...(roles ? { roles: roles.candidate } : {}),
              askedFrom,
              signal: budget?.signal ?? signal,
              acquisitionCheck: budget?.check ?? (() => work.signal.throwIfAborted()),
            },
            Object.assign(work, { id: work.permit.attemptId, at: attemptAt }),
            space?.asks ?? due,
          );
        } catch (error) {
          if (!(error instanceof NoRoom || error instanceof PollWaits) || work.closed) throw error;
          await recordAttempt(work, {
            outcome: "held",
            held: error.reason,
            attemptAt,
            freshnessWindowSec: src.freshnessWindowSec,
            error: error.message,
          });
          return {
            count: 0,
            durationMs: Date.now() - started,
            outcome: "held" as const,
            ...(error instanceof NoRoom
              ? { held: { bytes: error.bytes, reason: error.reason } }
              : {}),
            error: error.message,
          };
        }
      },
      failed: (tx, err) =>
        upsertSourceStatus(tx, src.id, {
          freshnessWindowSec: src.freshnessWindowSec,
          outcome: "error",
          attemptAt,
          error: feedErrorMessage(src, err, deps.credentials ?? NO_CREDENTIALS),
        }),
    });
    if ("result" in end) {
      roles?.settle(end.result);
      return end.result;
    }
    // Whatever it read into memory goes with it: the next poll starts from the last accepted one.
    return { count: 0, durationMs: Date.now() - started, superseded: true };
  } catch (err) {
    roles?.settle(undefined);
    throw err;
  } finally {
    budget?.close();
    // A trial that ended with its process or its feed tells nothing of either.
    if (deps.stopping?.aborted || deps.retired?.aborted) await space?.giveBack();
    await space?.release();
  }
}

/** A poll of one payload that answered: it states everything. */
const HEARD: StatesAsked = { confirmed: true, standIn: false };

/** The longest a poll waits for a request of earlier work before it leaves its tick. */
const MAX_ADMISSION_WAIT_MS = 120_000;

/** What a poll reads and changes of its feed's memory, and what of it the next one sees. */
interface PollRoles {
  candidate: RoleState;
  /** Makes the poll's changes the feed's, as its outcome allows: none of a superseded one. */
  settle: (result: RunResult | undefined) => void;
}

/**
 * A poll works on a copy of its feed's memory: its payloads, cadences and
 * index only become the feed's once it ended under its authority. A format that
 * accepts a poll whole or not at all takes nothing over from a failed one, and one that pages
 * through its lists only what a partial publication accepted. Any other
 * keeps what it fetched as not accepted yet (`RoleState.unaccepted`): the next poll
 * reads it once more, without asking for it again before its interval.
 */
function pollRoles(src: CatalogFeed, accepted: RoleState | undefined): PollRoles | undefined {
  if (accepted === undefined) return undefined;
  const slot = slotOf(src);
  const paged = Object.values(src.endpoints).some((endpoint) => endpoint.pagination !== undefined);
  const candidate: RoleState = {
    ...accepted,
    lastFetchedAt: { ...accepted.lastFetchedAt },
    acceptedRevision: { ...accepted.acceptedRevision },
    payloads: { ...accepted.payloads },
    urls: { ...accepted.urls },
    unaccepted: { ...accepted.unaccepted },
    items: { ...accepted.items },
    failing: { ...accepted.failing },
    incomplete: { ...accepted.incomplete },
    answers: Object.fromEntries(
      Object.entries(accepted.answers).map(([role, answers]) => [role, { ...answers }]),
    ),
  };
  return {
    candidate,
    settle(result) {
      // An outage is warned of once, also where the rest of the poll is dropped.
      if (slot.atomicMeasurements) accepted.failing = candidate.failing;
      if (!takesOver(slot, result, paged)) {
        for (const role of result?.acceptedEndpoints ?? []) {
          copyRole(accepted, candidate, role);
          // It was built from what this replaces.
          delete accepted.statusIndex;
          delete accepted.statusIndexWhole;
        }
        return;
      }
      Object.assign(accepted, candidate);
      if (candidate.statusIndex === undefined) delete accepted.statusIndex;
      if (candidate.statusIndexWhole === undefined) delete accepted.statusIndexWhole;
    },
  };
}

/**
 * Whether what a poll fetched stands for the next one, by how it ended; undefined: it threw.
 *
 * This decides beside `heardBy`, for it asks something else: not what was accepted, but
 * whether answers nobody accepted may wait in memory to be read once more without asking.
 * That hangs on the format. Answers that make sense only together may not wait for others,
 * and behind a page or a list of changes that nobody stored the next poll would miss some.
 */
function takesOver(slot: SlotDescriptor, result: RunResult | undefined, paged: boolean): boolean {
  // Nothing of it was read: it is due again soon (`nextRequests`), or a daily feed would lose its day.
  if (result?.held !== undefined) return false;
  if (slot.atomicCandidate || slot.atomicMeasurements || slot.coherent) {
    return (
      result !== undefined &&
      result.error === undefined &&
      result.outcome !== "partial" &&
      !(slot.atomicMeasurements && (result.rejected ?? 0) > 0)
    );
  }
  // Do not move a page or delta boundary on a failed publication.
  if (!slot.transactionalRoles && !paged) return true;
  if (result?.withheld !== undefined) return false;
  return (
    result !== undefined &&
    result.error === undefined &&
    (result.outcome === undefined ||
      result.outcome === "validated_unchanged" ||
      result.outcome === "changed" ||
      result.outcome === "complete_empty")
  );
}

/** Runs an admitted poll by the acquisition its slot declares. */
async function runAdmitted(
  src: CatalogFeed,
  deps: RunDeps,
  attempt: PollAttempt,
  due: readonly string[],
): Promise<RunResult> {
  return withCredentials(src, deps, attempt, (held) => acquire(src, held, attempt, due));
}

async function acquire(
  src: CatalogFeed,
  deps: RunDeps,
  attempt: PollAttempt,
  due: readonly string[],
): Promise<RunResult> {
  const slot = slotOf(src);
  const key = slotKey(src.domain, slot.id);
  const acquisition = plannedBy(slot, src);
  const session = sessionOf(slot, src);
  if (deps.raw && slotFacts(slot).retention.raw === "never") {
    throw new Error(
      `${key}: raw archive capture is unsupported pending upstream-rights qualification`,
    );
  }
  if (acquisition?.sharedBudget || (acquisition && slot.messageWindow)) {
    await assertMayKeep(deps.sql, src.id);
  }
  if (session === undefined) return runAttempt(src, deps, attempt, due);
  // Its plan reads every endpoint it asks as one answer.
  spentBy(attempt.permit).answered.push(...due);
  return runSession(src, session, scheduledRequests(deps, src, due), attempt, TRUSTED_CHECKS[key]);
}

/** Refuses a poll that builds on bodies of earlier ones while its source may keep none. */
async function assertMayKeep(sql: Sql, sourceId: string): Promise<void> {
  const [forbidden] = await sql`
    SELECT 1 FROM conditions.source s WHERE s.id = ${sourceId} AND ${sql.unsafe(RAW_FORBIDDEN)}`;
  if (forbidden) {
    throw new Error(
      `${sourceId}: its documents may be kept no longer, and its polls build on the ones before them`,
    );
  }
}

async function runAttempt(
  src: CatalogFeed,
  deps: RunDeps,
  attempt: PollAttempt,
  due: readonly string[],
): Promise<RunResult> {
  const start = Date.now();
  const httpDeadline = start + 120000;
  const steps = new PollSteps(start);
  const attemptAt = attempt.at;
  const attemptId = attempt.id;
  // What this attempt downloaded: set once the fetch returns, then carried on
  // every poll fact recorded after it (the raw-payload
  // identity an archived blob will be filed under).
  const statusState: AttemptStatusState = { sourceClockNetworkValidated: false };
  const { answered } = spentBy(attempt.permit);
  const slot = slotOf(src);
  const importers = deps.importers ?? sharedImporters();
  // What a poll came to because this process cut it short says nothing of its publisher.
  const assertWanted = () => deps.egress?.signal.throwIfAborted();
  const recordStatus: RecordStatus = async (known, states) => {
    assertWanted();
    const update = slot.sourceClock
      ? { ...known, attemptAt, networkValidated: statusState.sourceClockNetworkValidated }
      : known;
    // A publisher whose own clock stood still says nothing of now, and nothing of it is renewed.
    const said = slot.sourceClock ? undefined : states;
    const heard = heardBy(src, deps.roles, answered, {
      reads: update.outcome === "complete_empty",
      states: said ?? "missing",
    });
    await recordAttempt(attempt, {
      ...update,
      ...(statusState.payloadHashes ? { payloadHashes: statusState.payloadHashes } : {}),
      ...(usedAnswers(update) ? { heard: said ? heard : answeredOnly(heard) } : {}),
    });
  };
  const capture = (tier: RawTier | undefined): RawCaptureTarget | undefined =>
    deps.raw !== undefined && tier !== undefined
      ? {
          archive: deps.raw,
          meta: {
            sourceId: src.id,
            fetchId: attemptId,
            fetchedAt: new Date(attemptAt),
            tier,
            permit: attempt.permit,
          },
        }
      : undefined;
  const feedCapture = capture(rawTierFor(src, "feed"));
  const referenceCapture = capture(rawTierFor(src, "reference"));

  // Every egress path (feed, catalog, site-table, OAuth, mTLS) goes through
  // one guarded, authorized fetch per role; the scheduler passes undici's fetch.
  const credentials = deps.credentials ?? NO_CREDENTIALS;
  const fetchFor = (role: string) => {
    const request =
      src.endpoints[role]?.decoder === undefined ? scheduledRequests(deps, src, [role]) : deps;
    return feedFetch(src, { ...request, credentials }, role);
  };
  const failAt = (stage: "fetch" | "stream" | "parse") => async (err: unknown) => {
    assertWanted();
    return failAttemptStage(stage, src, credentials, start, recordStatus, err);
  };
  // Nothing is asked of a publisher whose answer could not be decoded.
  let reader: string;
  try {
    reader = readerOf(src, await importerOf(importers, src));
  } catch (err) {
    return failAt("parse")(err);
  }
  const teeFor = (c: RawCaptureTarget | undefined): StreamTeeFactory =>
    c ? archivingTee(c.archive, c.meta) : digestOnlyTee;

  // Load the reference data (a site table, a station registry) before the feed
  // fetch, so the streaming path has its join map ready. Each loads on its
  // endpoint's own cadence, through the same guarded fetch as the feed.
  const reference: Record<string, { decoder: string; table: Compiled }> = {};
  for (const [role, endpoint] of Object.entries(src.endpoints)) {
    if (endpoint.decoder === undefined) continue;
    const received =
      src.rawRetention !== "none" && src.rights.retention !== false
        ? beginTransfer(spentBy(attempt.permit), src, role)
        : undefined;
    let table: Compiled | undefined;
    try {
      table = await loadReference(
        src,
        role,
        fetchFor(role),
        Date.now,
        teeFor(referenceCapture),
        credentials,
        importers,
        () => assertPermit(deps.authority.store, attempt.permit),
        attempt.permit,
        received,
        deps.signal,
      );
    } catch (err) {
      if (!deps.signal?.aborted) throw err;
      return failAt("fetch")(err);
    }
    if (table !== undefined) {
      reference[role] = { decoder: endpoint.decoder, table };
      continue;
    }
    // A COLD failure of reference data the feed declares (none ever loaded,
    // not even stale) means its readings would lose their geometry, whether or
    // not the format requires the table. Treat it like a fetch failure: skip
    // the write and preserve the last good publication.
    const error = `${role} (${endpoint.decoder}) cold failure — no geometry map built`;
    coreLog.warn(`[ingest] ${src.id}: ${error} — skipping the write, preserving last-good`);
    await recordStatus({ freshnessWindowSec: src.freshnessWindowSec, outcome: "error", error });
    return { count: 0, durationMs: Date.now() - start, error };
  }
  steps.lap("reference");

  const facts: Facts = {
    fetchedAt: attemptAt,
    cadenceSec: src.cadenceSec,
    endpointUrls: endpointUrls(src, credentials),
  };

  const buildPollContext = (opts: {
    acceptFetch?: PollContext["acceptFetch"];
    warning?: string;
    incomplete?: string;
    statesComplete: boolean;
    states: StatesAsked;
    offersLeftOut: boolean;
    reread?: boolean;
    window?: MessageWindow;
  }): PollContext => ({
    src,
    deps,
    attempt,
    start,
    steps,
    recordStatus,
    identity: {
      at: attemptAt,
      id: attemptId,
      permit: attempt.permit,
      ...(statusState.payloadHashes ? { payloadHashes: statusState.payloadHashes } : {}),
      heard: (believed, refused = []) =>
        heardBy(src, deps.roles, answered, {
          reads: true,
          states: !believed ? "withheld" : opts.states.confirmed ? "heard" : "missing",
          refused,
        }),
    },
    ...(opts.acceptFetch ? { acceptFetch: opts.acceptFetch } : {}),
    ...(opts.warning ? { warning: opts.warning } : {}),
    ...(opts.incomplete ? { incomplete: opts.incomplete } : {}),
    statesComplete: opts.statesComplete,
    states: opts.states,
    offersLeftOut: opts.offersLeftOut,
    ...(opts.reread ? { reread: true } : {}),
    atomicCandidate: slot.atomicCandidate === true,
    ...(opts.window ? { window: opts.window } : {}),
  });

  if (slot.modes.includes("stream")) {
    // A payload too large to buffer decoded (NDW's 70 MB DATEX flow document):
    // download it gzipped, then pass it on as it is gunzipped. An HTTP error
    // names the URL with the feed's secrets scrubbed, path included.
    const secrets = feedSecretValues(src, credentials);
    const redact = (s: string) => redactSecrets(redactUrl(s), secrets);
    const failStream = failAt("stream");
    const noteOutdated = (roles: readonly string[] = []) => {
      for (const role of roles) referenceOutdated(src, role);
    };
    let body: HeldDocument;
    try {
      const spent = spentBy(attempt.permit);
      const received = beginTransfer(spent, src, "main");
      body = await fetchStreamedBody(
        src,
        bodyStreamFrom(fetchFor("main"), redact),
        deps.now,
        credentials,
        deps.signal,
      );
      received();
      answered.push("main");
      steps.lap("fetch");
    } catch (err) {
      return failStream(err);
    }
    const turn = pollTurn(src, deps, steps);
    try {
      let decoded: DecodeResult;
      try {
        const streamed = await streamFeed(
          importers,
          src,
          body,
          { facts, reference, turn, ...(deps.signal ? { signal: deps.signal } : {}) },
          teeFor(feedCapture),
        );
        statusState.payloadHashes = [streamed.payload.sha256];
        if (deps.roles) deps.roles.lastFetchedAt["main"] = Date.parse(attemptAt);
        decoded = streamed.decoded;
        noteOutdated(decoded.output.referenceOutdated);
        steps.lap("stream");
      } catch (err) {
        if (err instanceof ImporterError) noteOutdated(err.referenceOutdated);
        return failStream(err);
      }
      return await finishPoll(
        buildPollContext({ statesComplete: true, states: HEARD, offersLeftOut: false }),
        slot,
        decoded.output,
        { heldPayload: true, skipped: decoded.skipped },
      );
    } finally {
      turn.end();
    }
  }

  const failFetch = failAt("fetch");
  const failParse = failAt("parse");

  let swept: SweptParts;
  try {
    swept = await sweptParts(deps.sql, src.id);
  } catch (err) {
    return failFetch(err);
  }
  const fetched = await fetchDataRoles({
    spent: spentBy(attempt.permit),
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
    ...(feedCapture ? { feedCapture } : {}),
    statusState,
    swept,
    recordStatus,
    failFetch,
  });
  if (fetched.status === "done") return fetched.result;
  steps.lap("fetch");

  return parseAndFinishRoles({
    src,
    slot,
    deps,
    importers,
    attempt,
    steps,
    due,
    fetched: fetched.fetched,
    fresh: fetched.fresh,
    ...(fetched.keptRoles ? { keptRoles: fetched.keptRoles } : {}),
    reference,
    facts,
    reread: fetched.reread,
    stoodIn: fetched.stoodIn,
    answeredAt: fetched.answeredAt,
    ...(fetched.bulletin !== undefined ? { bulletin: fetched.bulletin } : {}),
    ...(fetched.bulletinLacks !== undefined ? { bulletinLacks: fetched.bulletinLacks } : {}),
    buildPollContext: (decodedBy, window) =>
      buildPollContext({
        acceptFetch: (heard) => {
          fetched.acceptFetch(readerOf(src, decodedBy), heard.answered);
          for (const role of heard.bodies)
            if (fetched.keptRoles) fetched.keptRoles.acceptedRevision[role] = attemptId;
          for (const role of heard.refused) forgetAnswers(src.id, deps.fetchState, role);
        },
        ...(fetched.warning ? { warning: fetched.warning } : {}),
        ...(fetched.incomplete ? { incomplete: fetched.incomplete } : {}),
        statesComplete: fetched.statesComplete,
        states: fetched.states,
        offersLeftOut: fetched.offersLeftOut,
        reread: fetched.reread,
        ...(window ? { window } : {}),
      }),
    failFetch,
    failParse,
  });
}
