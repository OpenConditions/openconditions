import { deserialize, serialize } from "node:v8";
import { coreLog, type RawTier } from "@openconditions/core/server";
import type {
  CatalogFeed,
  ParseContext,
  ParseOutput,
  PayloadDigest,
} from "@openconditions/ingest-framework";
import {
  drainSkipped,
  feedSecretValues,
  redactSecrets,
  redactUrl,
} from "@openconditions/ingest-framework";
import { assertPermitted } from "../acquisition/permit.js";
import { formatOf } from "../domains.js";
import { feedErrorMessage } from "../feed-error.js";
import { archivingTee, digestOnlyTee, type StreamTeeFactory } from "../raw/stream-tee.js";
import { rawTierFor } from "../raw/tiers.js";
import { acquisitionBudget } from "./acquisition-budget.js";
import { bodyStreamFrom } from "./body-stream.js";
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
} from "./run-types.js";
import type { SmnWindow } from "./smn-messages.js";
import { openPollAttempt, type SourceStatusUpdate, upsertSourceStatus } from "./source-status.js";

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
 *   3. Parse the latest payloads of every data endpoint through the feed's
 *      format into record drafts.
 *   4. Resolve any OpenLR-only situations via the map-match service.
 *   5. Write the drafts as one complete snapshot: a situations format's
 *      situations, or a measurements format's sites, readings and derived
 *      situations in one transaction.
 *   6. Bind the situations that changed to the segment spine.
 *
 * A feed this instance has not approved is refused before anything else.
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
  if (src.format === "geonet") {
    return runGeonet(src, {
      sql: deps.sql,
      fetch: feedFetch(src, deps),
      now: deps.now,
      model: writeModel(deps.model),
      raw: deps.raw,
      parseProcess: deps.parseProcess,
    });
  }
  if (src.format === "smhi-metobs" && src.disabled) {
    return {
      count: 0,
      durationMs: 0,
      outcome: "missing_configuration",
      error: `SMHI qualification gate: ${src.disabled.reason}`,
    };
  }
  const priorRoles =
    (formatOf(src).atomicCandidate ||
      formatOf(src).atomicMeasurements ||
      src.format === "smhi-metobs") &&
    deps.roles
      ? (deserialize(serialize(deps.roles)) as RoleState)
      : undefined;
  const restoreRoles = () => {
    if (priorRoles && deps.roles) {
      const failing = deps.roles.failing;
      for (const key of Object.keys(deps.roles))
        delete (deps.roles as unknown as Record<string, unknown>)[key];
      Object.assign(deps.roles, priorRoles);
      if (formatOf(src).atomicMeasurements) deps.roles.failing = failing;
    }
  };
  const attemptAt = deps.now();
  if (src.rawRetention === "none" && deps.roles !== undefined) {
    deps.roles.payloads = {};
    deps.roles.urls = {};
    deps.roles.items = {};
    deps.roles.answers = {};
  }
  const due = rolesDue(src, deps.roles, Date.parse(attemptAt));
  if (due.length === 0) return { count: 0, durationMs: 0, notDue: true };
  const attempt: PollAttempt = {
    id: await openPollAttempt(deps.sql, src.id, attemptAt),
    at: attemptAt,
    closed: false,
  };
  const budget = src.acquisitionLimits
    ? acquisitionBudget(src.acquisitionLimits, deps.fetch, deps.signal)
    : undefined;
  try {
    if (src.format === "jma-xml") return await runJma(src, deps, attempt);
    const accepted = deps.roles;
    const candidate =
      accepted && formatOf(src).transactionalRoles
        ? {
            ...accepted,
            lastFetchedAt: { ...accepted.lastFetchedAt },
            payloads: { ...accepted.payloads },
            urls: { ...accepted.urls },
            items: { ...accepted.items },
            failing: { ...accepted.failing },
            answers: Object.fromEntries(
              Object.entries(accepted.answers).map(([role, answers]) => [role, { ...answers }]),
            ),
          }
        : undefined;
    const result = await runAttempt(
      src,
      {
        ...deps,
        ...(candidate ? { roles: candidate } : {}),
        ...(budget
          ? { fetch: budget.fetch, signal: budget.signal, acquisitionCheck: budget.check }
          : {}),
      },
      attempt,
      due,
    );
    if (
      candidate &&
      accepted &&
      result.error === undefined &&
      (result.outcome === undefined ||
        result.outcome === "validated_unchanged" ||
        result.outcome === "changed" ||
        result.outcome === "complete_empty")
    ) {
      Object.assign(accepted, candidate);
      if (candidate.statusIndex === undefined) delete accepted.statusIndex;
    }
    if (
      result.error ||
      result.outcome === "partial" ||
      (formatOf(src).atomicMeasurements && (result.rejected ?? 0) > 0)
    )
      restoreRoles();
    return result;
  } catch (err) {
    restoreRoles();
    if (!attempt.closed) {
      await upsertSourceStatus(deps.sql, src.id, {
        freshnessWindowSec: src.freshnessWindowSec,
        outcome: "error",
        attemptAt,
        attemptId: attempt.id,
        error: feedErrorMessage(src, err, deps.env),
      }).catch((closeErr) =>
        coreLog.error(
          `[ingest] ${src.id}: could not close poll attempt ${attempt.id}`,
          feedErrorMessage(src, closeErr, deps.env),
        ),
      );
    }
    throw err;
  } finally {
    budget?.close();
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
  const format = formatOf(src);
  const recordStatus = async (update: SourceStatusUpdate) => {
    await upsertSourceStatus(deps.sql, src.id, {
      ...update,
      ...(format.sourceClock ? { attemptAt } : {}),
      ...(format.sourceClock
        ? { publicationFresh: false, networkValidated: statusState.sourceClockNetworkValidated }
        : {}),
      attemptId,
      ...(statusState.payloadHashes ? { payloadHashes: statusState.payloadHashes } : {}),
    });
    attempt.closed = true;
  };
  const capture = (tier: RawTier | undefined): RawCaptureTarget | undefined =>
    deps.raw !== undefined && tier !== undefined
      ? {
          archive: deps.raw,
          meta: { sourceId: src.id, fetchId: attemptId, fetchedAt: new Date(attemptAt), tier },
        }
      : undefined;
  const feedCapture = capture(rawTierFor(src, "feed"));
  const referenceCapture = capture(rawTierFor(src, "reference"));

  // Every egress path (feed, catalog, site-table, OAuth, mTLS) goes through
  // one guarded, authorized fetch per role; the scheduler passes undici's fetch.
  const env = deps.env ?? process.env;
  const fetchFor = (role: string) => feedFetch(src, { ...deps, env }, role);
  if (format.acquisitionBlockedReason) {
    const error = format.acquisitionBlockedReason;
    await recordStatus({ freshnessWindowSec: src.freshnessWindowSec, outcome: "error", error });
    return { count: 0, durationMs: Date.now() - start, error };
  }
  if (format.acquisitionBlocked) throw new Error(format.acquisitionBlocked);
  const teeFor = (c: RawCaptureTarget | undefined): StreamTeeFactory =>
    c ? archivingTee(c.archive, c.meta) : digestOnlyTee;

  // Discard whatever a PREVIOUS run left behind. Most failure paths below return
  // before the drain at the end, so without this reset a run that parsed and then
  // failed (shrink tripwire, fan-out threshold, write error) would carry its count
  // into the next successful run and report the two summed — reading as a sudden
  // doubling of the loss rather than the same loss counted twice.
  drainSkipped(src.id);

  // Load the reference data (a site table, a station registry) before the feed
  // fetch, so the streaming path has its join map ready. Each loads on its
  // endpoint's own cadence, through the same guarded fetch as the feed.
  const reference: Record<string, unknown> = {};
  for (const [role, endpoint] of Object.entries(src.endpoints)) {
    if (endpoint.decoder === undefined) continue;
    const data = await loadReference(
      src,
      role,
      fetchFor(role),
      Date.now,
      teeFor(referenceCapture),
      env,
    );
    if (data !== undefined) {
      reference[role] = data;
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

  const payloadEvidence: Record<string, readonly PayloadDigest[]> = {};
  const ctx: ParseContext = {
    fetchedAt: attemptAt,
    cadenceSec: src.cadenceSec,
    reference,
    payloadEvidence,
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
      ...(statusState.payloadHashes ? { payloadHashes: statusState.payloadHashes } : {}),
      ...(opts.captureEvidence ? { captureEvidence: "acquired" as const } : {}),
    },
    ...(opts.acceptFetch ? { acceptFetch: opts.acceptFetch } : {}),
    ...(opts.warning ? { warning: opts.warning } : {}),
    statesComplete: opts.statesComplete,
    offersLeftOut: opts.offersLeftOut,
    atomicCandidate: format.atomicCandidate === true,
    ...(opts.smnWindow ? { smnWindow: opts.smnWindow } : {}),
  });

  if (format.stream) {
    // A payload too large to buffer decoded (NDW's 70 MB DATEX flow document):
    // download it gzipped, then gunzip → SAX. An HTTP error names the URL with
    // the feed's secrets scrubbed, path included.
    const { stream } = format;
    const secrets = feedSecretValues(src, env);
    const redact = (s: string) => redactSecrets(redactUrl(s), secrets);
    const failStream = (err: unknown) =>
      failAttemptStage("stream", src, env, start, recordStatus, err);
    let body: StreamedBody;
    try {
      body = await fetchStreamedBody(src, bodyStreamFrom(fetchFor("main"), redact), deps.now, env);
      steps.lap("fetch");
    } catch (err) {
      return failStream(err);
    }
    const parseAndFinish = async (): Promise<RunResult> => {
      steps.lap("gate");
      let parsed: ParseOutput;
      try {
        const streamed = await streamFeed(
          src,
          stream,
          body,
          // Added here only: the context of a poll that is parsed in the child process is plain data.
          { ...ctx, referenceOutdated: (role) => referenceOutdated(src, role, env) },
          teeFor(feedCapture),
        );
        statusState.payloadHashes = [streamed.payload.sha256];
        if (deps.roles) deps.roles.lastFetchedAt["main"] = Date.parse(attemptAt);
        parsed = streamed.output;
        steps.lap("stream");
      } catch (err) {
        return failStream(err);
      }
      return finishPoll(
        buildPollContext({ captureEvidence: true, statesComplete: true, offersLeftOut: false }),
        format,
        parsed,
        { heldPayload: true },
      );
    };
    // As for a buffered payload, the drafts stay on the heap until their write
    // commits, so the gate holds through the write, not just the parse.
    return deps.parseGate
      ? deps.parseGate.run(body.bytes, parseAndFinish, src.id)
      : parseAndFinish();
  }

  const failFetch = (err: unknown) => failAttemptStage("fetch", src, env, start, recordStatus, err);
  const failParse = (err: unknown) => failAttemptStage("parse", src, env, start, recordStatus, err);

  const fetched = await fetchDataRoles({
    src,
    format,
    deps,
    env,
    due,
    attemptAt,
    start,
    httpDeadline,
    ctx,
    payloadEvidence,
    ...(feedCapture ? { feedCapture } : {}),
    statusState,
    recordStatus,
    failFetch,
  });
  if (fetched.status === "done") return fetched.result;
  steps.lap("fetch");

  return parseAndFinishRoles({
    src,
    format,
    deps,
    attempt,
    steps,
    due,
    fetched: fetched.fetched,
    fresh: fetched.fresh,
    ...(fetched.keptRoles ? { keptRoles: fetched.keptRoles } : {}),
    reference,
    ctx,
    ...(fetched.smnRetrieval !== undefined ? { smnRetrieval: fetched.smnRetrieval } : {}),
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
