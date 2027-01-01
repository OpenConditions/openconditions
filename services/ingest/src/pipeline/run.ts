import { setTimeout as delay } from "node:timers/promises";
import { deserialize, serialize } from "node:v8";
import { coreLog, type RawTier } from "@openconditions/core/server";
import {
  type AcquisitionDescriptor,
  type Facts,
  plannedBy,
  slotFacts,
  slotKey,
} from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  FRAMEWORK_VERSION,
  feedSecretValues,
  NO_CREDENTIALS,
  redactSecrets,
  redactUrl,
} from "@openconditions/ingest-framework";
import { RAW_FORBIDDEN } from "@openconditions/storage";
import { assertPermitted } from "../acquisition/permit.js";
import { workGate } from "../authority/dispatch.js";
import {
  type Admission,
  admitWork,
  assertPermit,
  closeSuperseded,
  WorkSuperseded,
} from "../authority/permit.js";
import { storedAccounts } from "../authority/provider-account.js";
import { slotOf } from "../domains.js";
import { feedErrorMessage } from "../feed-error.js";
import { ImporterError } from "../importers/child-process.js";
import type { Compiled, DecodeResult } from "../importers/decode.js";
import { importers as sharedImporters } from "../importers/installed.js";
import { archivingTee, digestOnlyTee, type StreamTeeFactory } from "../raw/stream-tee.js";
import { rawTierFor } from "../raw/tiers.js";
import { acquisitionBudget } from "./acquisition-budget.js";
import { bodyStreamFrom } from "./body-stream.js";
import { cachePacing } from "./cache-pacing.js";
import { withCredentials } from "./credentialed.js";
import { endpointUrls } from "./facts.js";
import { runGeonet } from "./geonet.js";
import { runJma } from "./jma-run.js";
import { fetchStreamedBody, type StreamedBody, streamFeed } from "./measured-data.js";
import { PollSteps } from "./poll-steps.js";
import { writeModel } from "./publish.js";
import { loadReference, referenceOutdated } from "./reference.js";
import { fetchDataRoles } from "./run-fetch.js";
import { finishPoll } from "./run-finish.js";
import { parseAndFinishRoles } from "./run-parse.js";
import {
  type AttemptStatusState,
  failAttemptStage,
  feedFetch,
  type PollAttempt,
  type PollContext,
  type RawCaptureTarget,
  type RoleState,
  type RunDeps,
  type RunResult,
  rolesDue,
  type Sql,
  turnGroup,
  type WorkEgress,
} from "./run-types.js";
import type { SmnWindow } from "./smn-messages.js";
import { recordAttempt, type SourceStatusUpdate } from "./source-status.js";

export type { RoleState, RunDeps, RunResult } from "./run-types.js";
export {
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
  const accounts = deps.accounts ?? storedAccounts(deps.sql);
  const pacing =
    slot.pacing === "cache-lifetime" ? cachePacing(deps.roles ?? src, accounts(src.id)) : undefined;
  await pacing?.restore();
  const attemptAt = deps.now();
  if (src.rawRetention === "none" && deps.roles !== undefined) {
    deps.roles.payloads = {};
    deps.roles.urls = {};
    deps.roles.items = {};
    deps.roles.answers = {};
  }
  const due = rolesDue(src, deps.roles, Date.parse(attemptAt), pacing);
  if (due.length === 0) return { count: 0, durationMs: 0, notDue: true };
  const admission = await admitPoll(src, deps, attemptAt);
  if ("refused" in admission) return { count: 0, durationMs: 0, refused: admission.refused };
  const { permit } = admission;
  const attempt: PollAttempt = { id: permit.attemptId, at: attemptAt, permit, closed: false };
  const started = Date.now();
  const ended = new AbortController();
  const work = workGate(deps.sql, deps.authority, permit, {
    perMinute: src.requestLimits?.perMinute,
  });
  const egress: WorkEgress = {
    // Once one request was refused, the rest of a fan-out need not ask.
    gate: (request) =>
      work.gate(request).catch((err: unknown) => {
        if (err instanceof WorkSuperseded) ended.abort(err);
        throw err;
      }),
    signal: AbortSignal.any([
      ended.signal,
      deps.authority.signal,
      ...(deps.retired ? [deps.retired] : []),
    ]),
  };
  const roles = pollRoles(src, deps.roles);
  const budget = src.acquisitionLimits
    ? acquisitionBudget(src.acquisitionLimits, deps.fetch, deps.signal)
    : undefined;
  try {
    const result = await runAdmitted(
      src,
      {
        ...deps,
        egress,
        accounts,
        ...(pacing ? { pacing } : {}),
        ...(roles ? { roles: roles.candidate } : {}),
        ...(budget
          ? { fetch: budget.fetch, signal: budget.signal, acquisitionCheck: budget.check }
          : {}),
      },
      attempt,
      due,
    );
    roles?.settle(result);
    return result;
  } catch (err) {
    if (err instanceof WorkSuperseded || egress.signal.aborted) {
      // Whatever it read into memory goes with it: the next poll starts from the last accepted one.
      const why = egress.signal.aborted ? egress.signal.reason : err;
      await retire(deps, attempt, why instanceof Error ? why.message : String(why));
      const superseded: RunResult = {
        count: 0,
        durationMs: Date.now() - started,
        superseded: true,
      };
      roles?.settle(superseded);
      return superseded;
    }
    roles?.settle(undefined);
    if (!attempt.closed) {
      await recordAttempt(deps.sql, permit, {
        freshnessWindowSec: src.freshnessWindowSec,
        outcome: "error",
        attemptAt,
        error: feedErrorMessage(src, err, deps.credentials ?? NO_CREDENTIALS),
      }).catch((closeErr: unknown) => {
        const why = feedErrorMessage(src, closeErr, deps.credentials ?? NO_CREDENTIALS);
        coreLog.error(`[ingest] ${src.id}: could not close poll attempt ${attempt.id}:`, why);
        return retire(deps, attempt, why);
      });
    }
    throw err;
  } finally {
    budget?.close();
    await work.drained();
  }
}

/** The attempts of this process that ended without their row saying so: the database was away. */
const unclosed = new Map<string, Set<number>>();

/** The longest a poll waits for a request of earlier work before it leaves its tick. */
const MAX_ADMISSION_WAIT_MS = 120_000;

/**
 * Admits the poll, waiting a while where only a request of earlier work is in
 * the way: after a restart that is the last request of the process before, and
 * a feed polled once a day should not lose its day to it.
 */
async function admitPoll(src: CatalogFeed, deps: RunDeps, at: string): Promise<Admission> {
  const deadline = performance.now() + MAX_ADMISSION_WAIT_MS;
  const ended = [...(unclosed.get(src.id) ?? [])];
  for (;;) {
    const admission = await admitWork(
      deps.sql,
      deps.authority,
      { feed: src, purpose: "poll", at },
      { ended, build: FRAMEWORK_VERSION },
    );
    if ("permit" in admission) {
      unclosed.delete(src.id);
      return admission;
    }
    const { refused } = admission;
    if (refused.reason !== "outstanding") return admission;
    const waitMs = refused.waitMs + 100;
    if (performance.now() + waitMs > deadline) return admission;
    const signal = AbortSignal.any([
      deps.authority.signal,
      ...[deps.retired, deps.signal].filter((s) => s !== undefined),
    ]);
    try {
      await delay(waitMs, undefined, { signal });
    } catch {
      return admission;
    }
  }
}

/** Closes a poll that lost its authority, once; it changed nothing. */
async function retire(deps: RunDeps, attempt: PollAttempt, why: string): Promise<void> {
  try {
    await closeSuperseded(deps.sql, attempt.permit, why.slice(0, 1_000));
  } catch (err) {
    coreLog.error(
      `[ingest] ${attempt.permit.sourceId}: could not close attempt ${attempt.id}`,
      err,
    );
    // The next poll of the feed closes it: this process knows that nothing of it runs.
    const { sourceId } = attempt.permit;
    unclosed.set(sourceId, (unclosed.get(sourceId) ?? new Set()).add(attempt.id));
  }
}

/** What a poll reads and changes of its feed's memory, and what of it the next one sees. */
interface PollRoles {
  candidate: RoleState;
  /** Makes the poll's changes the feed's, as its outcome allows: none of a superseded one. */
  settle: (result: RunResult | undefined) => void;
}

/**
 * A poll works on a copy of its feed's memory: its payloads, cadences and
 * index only become the feed's once it ended under its authority. A format that
 * accepts a poll whole or not at all takes nothing over from a failed one; any other
 * keeps what it fetched, so a payload that did not parse is still there to stand in.
 */
function pollRoles(src: CatalogFeed, accepted: RoleState | undefined): PollRoles | undefined {
  if (accepted === undefined) return undefined;
  const slot = slotOf(src);
  const whole =
    slot.atomicCandidate === true || slot.atomicMeasurements === true || slot.coherent === true;
  if (whole) {
    // These change their memory in place.
    const prior = deserialize(serialize(accepted)) as RoleState;
    let settled = false;
    const restore = () => {
      const { failing } = accepted;
      for (const key of Object.keys(accepted)) {
        delete (accepted as unknown as Record<string, unknown>)[key];
      }
      Object.assign(accepted, prior);
      if (slot.atomicMeasurements) accepted.failing = failing;
    };
    return {
      candidate: accepted,
      settle(result) {
        if (settled) return;
        settled = true;
        const kept =
          result !== undefined &&
          !result.superseded &&
          result.error === undefined &&
          result.outcome !== "partial" &&
          !(slot.atomicMeasurements && (result.rejected ?? 0) > 0);
        if (!kept) restore();
        else delete accepted.reparse;
      },
    };
  }
  const candidate: RoleState = {
    ...accepted,
    lastFetchedAt: { ...accepted.lastFetchedAt },
    payloads: { ...accepted.payloads },
    urls: { ...accepted.urls },
    items: { ...accepted.items },
    failing: { ...accepted.failing },
    answers: Object.fromEntries(
      Object.entries(accepted.answers).map(([role, answers]) => [role, { ...answers }]),
    ),
  };
  return {
    candidate,
    settle(result) {
      if (result?.superseded) return;
      const succeeded =
        result !== undefined &&
        result.error === undefined &&
        (result.outcome === undefined ||
          result.outcome === "validated_unchanged" ||
          result.outcome === "changed" ||
          result.outcome === "complete_empty");
      if (slot.transactionalRoles && !succeeded) return;
      Object.assign(accepted, candidate);
      if (succeeded) delete accepted.reparse;
      if (candidate.statusIndex === undefined) delete accepted.statusIndex;
      if (candidate.statusIndexWhole === undefined) delete accepted.statusIndexWhole;
    },
  };
}

/**
 * The slots whose reader builds on a state of its own, each with the trusted
 * transaction that decides what of a proposed state and its records may
 * stand. A slot with a state and no transaction here is not polled.
 */
const CHECKPOINTED: Readonly<
  Record<
    string,
    (
      src: CatalogFeed,
      acquisition: AcquisitionDescriptor,
      deps: RunDeps,
      attempt: PollAttempt,
    ) => Promise<RunResult>
  >
> = {
  "hazards/jma-xml": runJma,
  "hazards/geonet": (src, acquisition, deps, attempt) =>
    runGeonet(
      src,
      acquisition,
      {
        sql: deps.sql,
        fetch: feedFetch(src, deps),
        model: writeModel(deps.model),
        ...(deps.egress ? { signal: deps.egress.signal } : {}),
        ...(deps.raw ? { raw: deps.raw } : {}),
        ...(deps.importers ? { importers: deps.importers } : {}),
      },
      attempt,
    ),
};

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
  if (deps.raw && slotFacts(slot).retention.raw === "never") {
    throw new Error(
      `${key}: raw archive capture is unsupported pending upstream-rights qualification`,
    );
  }
  if (acquisition?.sharedBudget || (acquisition && slot.messageWindow)) {
    await assertMayKeep(deps.sql, src.id);
  }
  if (slot.state === undefined) return runAttempt(src, deps, attempt, due);
  const run = CHECKPOINTED[key];
  if (run === undefined || acquisition === undefined) {
    throw new Error(`${key}: nothing here can commit the state its reader keeps`);
  }
  return run(src, acquisition, deps, attempt);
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
  const slot = slotOf(src);
  const importers = deps.importers ?? sharedImporters();
  const recordStatus = async (update: SourceStatusUpdate) => {
    // What a poll came to because this process cut it short says nothing of its publisher.
    deps.egress?.signal.throwIfAborted();
    await recordAttempt(deps.sql, attempt.permit, {
      ...update,
      ...(slot.sourceClock ? { attemptAt } : {}),
      ...(slot.sourceClock
        ? { publicationFresh: false, networkValidated: statusState.sourceClockNetworkValidated }
        : {}),
      ...(statusState.payloadHashes ? { payloadHashes: statusState.payloadHashes } : {}),
    });
    attempt.closed = true;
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
  const fetchFor = (role: string) => feedFetch(src, { ...deps, credentials }, role);
  // Nothing is asked of a publisher whose answer could not be decoded.
  if (slot.acquisitionBlocked) {
    const error = slot.acquisitionBlocked;
    await recordStatus({ freshnessWindowSec: src.freshnessWindowSec, outcome: "error", error });
    return { count: 0, durationMs: Date.now() - start, error };
  }
  try {
    await importers.artifact(`${src.domain}/${slot.family}`);
  } catch (err) {
    return failAttemptStage("parse", src, credentials, start, recordStatus, err);
  }
  const teeFor = (c: RawCaptureTarget | undefined): StreamTeeFactory =>
    c ? archivingTee(c.archive, c.meta) : digestOnlyTee;

  // Load the reference data (a site table, a station registry) before the feed
  // fetch, so the streaming path has its join map ready. Each loads on its
  // endpoint's own cadence, through the same guarded fetch as the feed.
  const reference: Record<string, { decoder: string; table: Compiled }> = {};
  for (const [role, endpoint] of Object.entries(src.endpoints)) {
    if (endpoint.decoder === undefined) continue;
    const table = await loadReference(
      src,
      role,
      fetchFor(role),
      Date.now,
      teeFor(referenceCapture),
      credentials,
      importers,
      () => assertPermit(deps.sql, attempt.permit),
    );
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
    captureEvidence: boolean;
    acceptFetch?: () => void;
    warning?: string;
    statesComplete: boolean;
    offersLeftOut: boolean;
    smnWindow?: SmnWindow;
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
      ...(opts.captureEvidence ? { captureEvidence: "acquired" as const } : {}),
    },
    ...(opts.acceptFetch ? { acceptFetch: opts.acceptFetch } : {}),
    ...(opts.warning ? { warning: opts.warning } : {}),
    statesComplete: opts.statesComplete,
    offersLeftOut: opts.offersLeftOut,
    atomicCandidate: slot.atomicCandidate === true,
    ...(opts.smnWindow ? { smnWindow: opts.smnWindow } : {}),
  });

  if (slot.modes.includes("stream")) {
    // A payload too large to buffer decoded (NDW's 70 MB DATEX flow document):
    // download it gzipped, then pass it on as it is gunzipped. An HTTP error
    // names the URL with the feed's secrets scrubbed, path included.
    const secrets = feedSecretValues(src, credentials);
    const redact = (s: string) => redactSecrets(redactUrl(s), secrets);
    const failStream = (err: unknown) =>
      failAttemptStage("stream", src, credentials, start, recordStatus, err);
    const noteOutdated = (roles: readonly string[] = []) => {
      for (const role of roles) referenceOutdated(src, role);
    };
    let body: StreamedBody;
    try {
      body = await fetchStreamedBody(
        src,
        bodyStreamFrom(fetchFor("main"), redact),
        deps.now,
        credentials,
      );
      steps.lap("fetch");
    } catch (err) {
      return failStream(err);
    }
    const parseAndFinish = async (): Promise<RunResult> => {
      steps.lap("gate");
      let decoded: DecodeResult;
      try {
        const streamed = await streamFeed(
          importers,
          src,
          body,
          { facts, reference, ...(deps.signal ? { signal: deps.signal } : {}) },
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
      return finishPoll(
        buildPollContext({ captureEvidence: true, statesComplete: true, offersLeftOut: false }),
        slot,
        decoded.output,
        { heldPayload: true, skipped: decoded.skipped },
      );
    };
    // As for a buffered payload, the drafts stay on the heap until their write
    // commits, so the gate holds through the write, not just the parse.
    return deps.parseGate
      ? deps.parseGate.run(body.bytes, parseAndFinish, src.id, turnGroup(src))
      : parseAndFinish();
  }

  const failFetch = (err: unknown) =>
    failAttemptStage("fetch", src, credentials, start, recordStatus, err);
  const failParse = (err: unknown) =>
    failAttemptStage("parse", src, credentials, start, recordStatus, err);

  const fetched = await fetchDataRoles({
    src,
    slot,
    deps,
    importers,
    credentials,
    due,
    attemptAt,
    start,
    httpDeadline,
    facts,
    ...(feedCapture ? { feedCapture } : {}),
    statusState,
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
    ...(fetched.bulletin !== undefined ? { bulletin: fetched.bulletin } : {}),
    buildPollContext: (smnWindow) =>
      buildPollContext({
        captureEvidence: fetched.captureEvidence,
        acceptFetch: fetched.acceptFetch,
        ...(fetched.warning ? { warning: fetched.warning } : {}),
        statesComplete: fetched.statesComplete,
        offersLeftOut: fetched.offersLeftOut,
        ...(smnWindow ? { smnWindow } : {}),
      }),
    failFetch,
    failParse,
  });
}
