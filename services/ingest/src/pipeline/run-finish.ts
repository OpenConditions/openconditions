import { coreLog } from "@openconditions/core/server";
import {
  type SlotDescriptor,
  type SnapshotInspection,
  slotFacts,
} from "@openconditions/importer-contract";
import type {
  DecodedRecords,
  RecordDraft,
  SkipCounts,
  StatusOutput,
} from "@openconditions/ingest-framework";
import { feedWithheld, resolveAttribution, skippedRecords } from "@openconditions/ingest-framework";
import { enrichReadings, type FlowOutput } from "@openconditions/road-network";
import {
  isDbTimeout,
  noteHeldBack,
  SeriesHeldBack,
  type WriteSummary,
} from "@openconditions/storage";
import { WorkSuperseded } from "../authority/permit.js";
import { NoRoom } from "../capacity/guard.js";
import { slotOf } from "../domains.js";
import { loadBaselineMap } from "./baseline-store.js";
import { bindRecords } from "./bind-records.js";
import { completeFlowSeries, heldBack, isReviewed, keepsIds, wholeOf } from "./completeness.js";
import { leftOutOf, narrowed } from "./narrow.js";
import {
  attributionStamp,
  changedSituations,
  logRejections,
  type Published,
  publishFeatures,
  publishFlows,
  publishReadings,
  publishSituations,
  refusedIn,
  stampAttribution,
  writeModel,
} from "./publish.js";
import { resolveOpenLr } from "./resolve.js";
import { tallyRestrictions } from "./restriction-tally.js";
import { vouchingRoles } from "./roles.js";
import {
  liveChangesBase,
  liveRoles,
  type PollContext,
  type RunResult,
  returnToAccepted,
} from "./run-types.js";
import { logUnlicensed } from "./unlicensed-sources.js";
import { unreadOf } from "./unread-records.js";

/** Fails a poll whose whole snapshot is held back, keeping the last good publication. */
function failHeldBack(poll: PollContext, error: string): Promise<RunResult> {
  coreLog.warn(`[ingest] ${poll.src.id}: ${error}`);
  return fail(poll, "error", error);
}

/**
 * Ends a poll whose list is in doubt, or goes on without it. Either way its endpoints are back
 * at what they were accepted with: the next answer is compared with what is stored of this one,
 * and nobody needs to read it again.
 */
function holdBack(poll: PollContext, why: string): Promise<RunResult> {
  const goesOn = poll.goOn?.(why);
  if (goesOn) return goesOn;
  const { roles } = poll.deps;
  if (roles) {
    for (const role of vouchingRoles(poll.src, "records"))
      if (roles.unaccepted[role]) returnToAccepted(roles, role);
  }
  return failHeldBack(poll, why);
}

/** Whether anything of a class is stored of a poll's source that an unread entry could be of. */
async function hasStored(
  { deps: { sql }, src }: PollContext,
  cls: "situation" | "feature",
): Promise<boolean> {
  const [row] = await sql`
    SELECT 1 FROM conditions.${sql(cls)} WHERE source_id = ${src.id} AND tombstoned_at IS NULL LIMIT 1`;
  return row !== undefined;
}

/** Records a failure that keeps the last good publication, and the run's result for it. */
async function fail(
  poll: PollContext,
  outcome: "failed" | "error",
  error: string,
  /** The publisher answered for what there is, though not for how it stands. */
  answered = false,
): Promise<RunResult> {
  await poll.recordStatus({
    freshnessWindowSec: poll.src.freshnessWindowSec,
    outcome,
    attemptAt: poll.identity.at,
    networkValidated: answered,
    durationMs: Date.now() - poll.start,
    ...(poll.unlicensedSources ? { unlicensedSources: poll.unlicensedSources } : {}),
    error,
  });
  return {
    count: 0,
    durationMs: Date.now() - poll.start,
    ...(outcome === "failed" ? { outcome } : {}),
    error,
  };
}

/**
 * Records a publication that failed, its transaction rolled back. One the
 * database ended for running or waiting too long is marked `db_timeout`, so a
 * feed that times out on every poll stands out in its status; the next tick
 * fetches and publishes again.
 */
function failPublish(poll: PollContext, err: unknown): Promise<RunResult> {
  // Not a failure of the publication, and nothing this poll may record any more.
  if (err instanceof WorkSuperseded || err instanceof NoRoom) throw err;
  coreLog.error(`[ingest] publish failed for source ${poll.src.id}:`, err);
  const message = err instanceof Error ? err.message : String(err);
  return fail(poll, "failed", isDbTimeout(err) ? `db_timeout: ${message}` : message);
}

/**
 * Binds the situations a poll changed. Graph binding is derived and
 * best-effort: it runs after the publication committed so a slow resolve never
 * holds the source's lock, and a failure here never fails the poll — the
 * work stays queued and the scheduler drains it.
 */
async function bindChanged(poll: PollContext, summary: WriteSummary): Promise<void> {
  const ids = changedSituations(summary);
  if (ids.length === 0) return;
  try {
    const bound = await bindRecords(poll.deps.sql, ids, { now: poll.deps.now });
    if (bound.attempted > 0 || bound.cleared > 0) {
      coreLog.info(
        `[ingest] ${poll.src.id}: bound ${bound.bound}/${bound.attempted} situations ` +
          `(cleared ${bound.cleared}, write errors ${bound.writeErrors}) ` +
          JSON.stringify(bound.byStatus),
      );
    }
  } catch (err) {
    coreLog.warn(`[ingest] ${poll.src.id}: graph binding failed:`, err);
  }
}

/** What of its source a poll's decode holds whole, as its format's policy and its answers have it. */
const wholeIn = (poll: PollContext, slot: SlotDescriptor, parse: DecodedRecords) =>
  wholeOf(slot, parse, {
    feed: poll.src,
    incomplete: poll.incomplete,
    statesComplete: poll.statesComplete,
  });

function publicationInput(poll: PollContext, skipped: SkipCounts) {
  return {
    ...skipsOf(skipped),
    ...(poll.unlicensedSources ? { unlicensedSources: poll.unlicensedSources } : {}),
    poll: poll.identity,
    durationMs: Date.now() - poll.start,
    now: poll.deps.now(),
    model: writeModel(poll.deps.model),
    incompleteAcquisition: poll.incomplete !== undefined,
    reread: poll.reread === true,
    ...(poll.session ? { session: poll.session } : {}),
  };
}

/**
 * A new changes cursor needs a list that ends the states it lacks, those it gave
 * unreadably among them, or a catch-up in which every state could be read:
 * nobody knows whose the others (`unread`) are, and they do not come again.
 */
function readingInput(
  poll: PollContext,
  skipped: SkipCounts,
  { whole, rejected, unread }: { whole: boolean; rejected: number; unread: number },
) {
  const input = {
    ...publicationInput(poll, skipped),
    rejected: rejected + skippedRecords(skipped),
  };
  const pending = poll.deps.roles?.unaccepted;
  if (!pending) return input;
  let changesCovered: boolean | undefined;
  for (const role of Object.keys(poll.src.endpoints)) {
    const base = liveChangesBase(poll.src, role);
    if (!base || (!pending[base] && !pending[role])) continue;
    changesCovered =
      (poll.states.confirmed || poll.session !== undefined) &&
      !input.incompleteAcquisition &&
      (pending[base] ? whole : unread === 0);
    if (!changesCovered) break;
  }
  return { ...input, changesCovered };
}

/**
 * Whether a poll was given states and none that could be used. A whole list ends
 * the stored ones instead, and changes may well be of places not stored.
 */
function statesUnread(
  { src, deps, identity }: PollContext,
  observations: readonly unknown[],
  unusable: number,
  whole: boolean,
): boolean {
  if (observations.length > 0 || unusable === 0 || whole) return false;
  const { roles } = slotOf(src);
  const asked = Date.parse(identity.at);
  return liveRoles(src).some(
    (role) =>
      roles[role]?.accumulatesSince === undefined &&
      (deps.roles === undefined || deps.roles.lastFetchedAt[role] === asked),
  );
}

/** The event or flow publication has committed and closed its attempt. */
async function finishBoundPublication(
  poll: PollContext,
  { summary, heard }: Pick<Published, "summary" | "heard">,
): Promise<void> {
  poll.steps.lap("write");
  poll.steps.writeMs = summary.stepsMs;
  logRejections(poll.src.id, summary);
  poll.acceptFetch?.(heard);
  await bindChanged(poll, summary);
  poll.steps.lap("bind");
}

/** Dispatches a decoded poll to the finisher matching its slot's kind. */
export function finishPoll(
  poll: PollContext,
  slot: SlotDescriptor,
  parse: DecodedRecords,
  options: {
    heldPayload: boolean;
    /** What the reader left unread, by reason. */
    skipped: SkipCounts;
    snapshotInspection?: SnapshotInspection;
  },
): Promise<RunResult> {
  poll.deps.acquisitionCheck?.();
  const { skipped } = options;
  if (parse.unlicensed) poll.unlicensedSources = parse.unlicensed.sources;
  logUnlicensed(poll.src.id, parse.unlicensed?.sources);
  if (poll.states.standIn && slot.kind !== "features") {
    // Nothing of it is news: the decode read again, as of now, what was current at an earlier poll.
    return fail(poll, "failed", poll.warning ?? "its live data was not answered", true);
  }
  if (slot.kind === "features") {
    return finishFeaturePoll(
      poll,
      slot,
      poll.states.standIn ? withoutStates(poll, parse) : parse,
      options.heldPayload,
      skipped,
    );
  }
  return slot.kind === "measurements"
    ? finishFlowPoll(poll, parse, slot, skipped)
    : finishEventPoll(poll, parse, slot, options.snapshotInspection, skipped);
}

/**
 * A decode without its readings, where what states them failed and its payload of
 * an earlier poll stood in: read again they would be dated as of now. What is
 * stored of them stands until it lapses by itself; the register beside them is news.
 */
function withoutStates(poll: PollContext, parse: DecodedRecords): DecodedRecords {
  poll.statesComplete = false;
  return { ...parse, observations: [] };
}

/**
 * The last stages of an event feed's poll: place OpenLR-only situations,
 * refuse a result the tripwires call suspect, stamp the catalogue's rights,
 * publish the complete snapshot, bind what changed.
 */
async function finishEventPoll(
  poll: PollContext,
  parse: DecodedRecords,
  slot: SlotDescriptor,
  inspection: SnapshotInspection | undefined,
  skipped: SkipCounts,
): Promise<RunResult> {
  const { src, deps } = poll;
  if (slot.ordersReports && parse.clocks === undefined) {
    return fail(poll, "failed", "its reader left out the publisher's clocks; nothing was stored");
  }
  if (parse.qualification === "unqualified") {
    return fail(
      poll,
      "failed",
      "provider current-snapshot contract is not qualified; preserving last-good publication",
    );
  }
  const { resolved, dropped, failed, unlocatable } = await resolveOpenLr(
    parse.situations,
    deps.openlrClient ?? null,
    deps.egress?.signal,
  );
  const accounting = parse.records;
  // A situation the resolver could not place is unlocatable only when the
  // resolver itself did not fail: a transport/validation failure means we do
  // not know where it is, which is a whole-source failure, not a disposition.
  const unread = unreadOf(parse, failed > 0 ? [] : unlocatable);
  // For an accounted snapshot the record accounting — not the raw input count —
  // decides whether an empty result is real: a snapshot of only terminal or
  // unplaceable records legitimately publishes no situations.
  const zeroResult =
    accounting === undefined
      ? (inspection?.inputRecords ?? 0) > 0 && resolved.length === 0
      : accounting.accepted > 0 && resolved.length === 0 && unlocatable.length === 0;
  if (failed > 0) return fail(poll, "failed", `OpenLR resolution failed for ${failed} request(s)`);
  const whole = wholeIn(poll, slot, parse);
  // Records the parser read but could not use. A snapshot that kept none of them fails (a
  // publisher that changed its shape), though what it lists of the stored ones stands.
  // Terminal records do not change that, since some feeds always carry them
  // (a type left to another feed). Nor do records the accounting holds as unlocatable (a
  // DATEX record with only an Alert-C location); a record dropped for want of geometry that
  // the accounting does not hold that way counts among the unusable ones. A bulletin and a
  // session decide on each message and against their state instead.
  const parseRejected = (parse.rejected ?? 0) + skippedRecords(skipped);
  const unusable =
    accounting === undefined
      ? dropped + parseRejected
      : parseRejected - Math.min(skipped.no_geometry ?? 0, accounting.unlocatable);
  const usable =
    accounting?.accepted ?? (poll.window || poll.session ? undefined : resolved.length);
  const unusableWhole =
    usable === 0 && unusable > 0
      ? `every usable record of the snapshot was rejected (${unusable})${skipNote(skipped)}`
      : undefined;
  const keeps = whole.situations && unread.entries > 0 && (await hasStored(poll, "situation"));
  if (unusableWhole !== undefined && !keeps) {
    const refused = await fail(poll, "failed", unusableWhole);
    return { ...refused, rejected: parseRejected, ...skipsOf(skipped) };
  }
  if (zeroResult && unusableWhole === undefined) {
    return fail(poll, "failed", "structurally non-empty snapshot produced zero usable situations");
  }
  const polledAt = new Date(poll.attempt.at);
  const situations = resolved.map((draft) => stampAttribution(draft, src, polledAt));

  const messages = parse.bulletin;
  const decided =
    messages === undefined
      ? (accounting?.terminal ?? 0)
      : messages.terminal + messages.expired + messages.withheld;
  // A complete snapshot withdraws every situation it does not hold, so a suspicious
  // one is as dangerous as a parse error. Checks that held every record against
  // the publisher's own state leave nothing to suspect. Of an accounted snapshot,
  // whose every input record has an explicit disposition, an empty one alone is.
  // What a bulletin decided on a message is explicit too.
  if (whole.situations && poll.session?.accounted !== true) {
    const { why } = await heldBack(poll, slot, "situation", "event", situations, {
      unread,
      accounted: accounting !== undefined || parse.bulletin !== undefined,
      settled: decided,
    });
    if (why !== undefined) return holdBack(poll, why);
  }

  const rejected = dropped + parseRejected;
  let published: Awaited<ReturnType<typeof publishSituations>>;
  poll.steps.lap("prepare");
  try {
    published = await publishSituations(deps.sql, src, {
      situations,
      ...(poll.window ? { window: poll.window, bulletin: parse.bulletin } : {}),
      whole: whole.situations,
      unread,
      stable: keepsIds(slot, src),
      ...(unusableWhole === undefined ? {} : { failure: unusableWhole }),
      ...(poll.warning ? { warning: poll.warning } : {}),
      sourcePublishedAt: parse.situationsPublishedAt,
      atomicCandidate: poll.atomicCandidate,
      clocks: parse.clocks,
      rejected,
      ...publicationInput(poll, skipped),
    });
    // The publication's transaction closed the attempt with the poll's success.
    poll.attempt.closed = true;
  } catch (err) {
    return failPublish(poll, err);
  }
  const { summary, outcome, failure } = published;
  await finishBoundPublication(poll, published);

  const c = summary.counts.situation;
  const durationMs = Date.now() - poll.start;
  // Situations the OpenLR resolver could not place.
  const dropNote = dropped > 0 ? ` (${dropped} dropped — no geometry)` : "";
  coreLog.info(
    `[ingest] ${src.id}: situations created=${c.created} updated=${c.updated} ` +
      `restored=${c.restored} withdrawn=${c.withdrawn} unchanged=${c.unchanged} ` +
      `of ${situations.length} in ${durationMs}ms${dropNote}${skipNote(skipped)} ` +
      `(${poll.steps.describe()})`,
  );
  return {
    count: c.created + c.updated + c.restored,
    durationMs,
    outcome,
    ...(failure === undefined ? {} : { error: failure }),
    activeEvents: situations.length - refusedIn(summary),
    inserted: c.created + c.restored,
    updated: c.updated,
    deleted: c.withdrawn,
    rejected: rejected + refusedIn(summary),
    ...skipsOf(skipped),
    ...(accounting !== undefined
      ? {
          snapshot: snapshotCounts(accounting, failed > 0 ? [] : unlocatable, situations),
        }
      : {}),
  };
}

/** A flow reader's output without the situations it worked out from the readings. */
const withoutDerived = (parse: FlowOutput): FlowOutput => ({
  ...parse,
  situations: parse.situations.filter(
    (s) => (s["provenance"] as { origin?: string } | undefined)?.origin !== "derived",
  ),
});

/**
 * The last stages of a flow feed's poll: apply the stored free-flow
 * baselines, stamp the catalogue's rights, write the measurement sites, their
 * readings and the derived congestion situations in one transaction with the
 * poll's status, then bind what changed. What the operator left out is dropped
 * once everything that is worked out of the whole poll has been. Where an empty answer is a complete
 * one, a poll without readings closes as that, its earlier readings left to
 * their own expiry. A format whose transient readings are `restated` ends, with a
 * complete poll that has readings, the transient series it no longer restates.
 * A poll that holds every feature of its source withdraws the stored ones it
 * lacks, unless the shrink tripwire calls their count suspect.
 */
async function finishFlowPoll(
  poll: PollContext,
  decoded: DecodedRecords,
  slot: SlotDescriptor,
  skipped: SkipCounts,
): Promise<RunResult> {
  if (slot.atomicMeasurements && skippedRecords(skipped) > 0) {
    return fail(poll, "error", "atomic measurements: malformed source records");
  }
  const { completeness, update } = slotFacts(slot);
  const { src, deps } = poll;
  const { features, observations, situations } = decoded;
  const parse: FlowOutput = { features, observations, situations };
  const whole = wholeIn(poll, slot, decoded);
  // Congestion and a level of service worked out from a speed are products of
  // the source's data: one whose data may not be worked into any has none.
  const derives = !feedWithheld(src).includes("derive");
  let output = derives ? parse : withoutDerived(parse);
  // Best-effort: a baseline-load failure must never throw away a good fetch —
  // fall back to the unenriched readings rather than reverting the feed. The
  // poll then cannot tell a cleared queue from an unknown one, so it keeps the
  // congestion it derived last instead of withdrawing it.
  let baselinesLoaded = true;
  try {
    const baselines = derives ? await loadBaselineMap(deps.sql, src.id) : undefined;
    if (baselines !== undefined && baselines.size > 0) {
      const attribution = resolveAttribution(src.attribution, new Date(poll.attempt.at));
      output = enrichReadings(output, baselines, {
        source: { ...src, attribution },
        format: src.format,
      });
    }
  } catch (err) {
    baselinesLoaded = false;
    coreLog.warn(`[ingest] ${src.id}: baseline-map load failed, skipping enrichment:`, err);
  }
  const unusable = (decoded.rejected ?? 0) + skippedRecords(skipped);
  if (output.observations.length === 0 && completeness.empty === "answer" && unusable === 0) {
    await poll.recordStatus(
      {
        freshnessWindowSec: src.freshnessWindowSec,
        outcome: "complete_empty",
        ...skipsOf(skipped),
        attemptAt: poll.identity.at,
        networkValidated: true,
        durationMs: Date.now() - poll.start,
        ...(poll.warning ? { error: poll.warning } : {}),
      },
      poll.states.confirmed ? "heard" : "missing",
    );
    poll.acceptFetch?.(poll.identity.heard(true));
    return {
      count: 0,
      durationMs: Date.now() - poll.start,
      outcome: "complete_empty",
      ...skipsOf(skipped),
    };
  }
  // A sensor network never legitimately vanishes to zero — this also covers a
  // 200-with-garbage body (parses to nothing) and any parse path that yields an
  // empty set without throwing.
  if (output.observations.length === 0) {
    const error = `flow feed produced zero measurements this cycle${skipNote(skipped)} — skipping the write to keep the last good publication`;
    coreLog.warn(`[ingest] ${src.id}: ${error}`);
    return fail(poll, "error", error);
  }
  let confirmedChange = false;
  const unread = unreadOf(decoded);
  if (whole.features) {
    const { why, confirmed } = await heldBack(poll, slot, "feature", "flow", output.features, {
      unread,
    });
    if (why !== undefined) return holdBack(poll, why);
    confirmedChange = confirmed === true;
  }
  const left = leftOutOf(src);
  const kept = narrowed(output, left);
  const stampOne = attributionStamp(src, new Date(poll.attempt.at));
  const stamp = (drafts: readonly RecordDraft[]) => drafts.map((d) => stampOne(d));
  const stamped: FlowOutput = {
    features: stamp(kept.features),
    observations: stamp(kept.observations),
    situations: stamp(kept.situations),
  };
  let published: Awaited<ReturnType<typeof publishFlows>>;
  poll.steps.lap("prepare");
  try {
    published = await publishFlows(deps.sql, src, {
      output: stamped,
      // The service derives them itself, from whatever readings the poll has.
      situationsComplete: baselinesLoaded && poll.incomplete === undefined,
      featuresComplete: whole.features,
      unread,
      stableSeries: keepsIds(slot, src),
      confirmedChange,
      completeSeries:
        !decoded.rejected &&
        !decoded.referenceOutdated?.length &&
        completeFlowSeries(decoded, {
          feed: src,
          incomplete: poll.incomplete,
          statesComplete: poll.statesComplete,
        }),
      restatesTransient:
        update.transient === "restated" && poll.statesComplete && poll.incomplete === undefined,
      atomic: slot.atomicMeasurements === true,
      ...(poll.warning ? { warning: poll.warning } : {}),
      ...(left?.history ? { keepsHistory: false } : {}),
      rejected: skippedRecords(skipped),
      ...publicationInput(poll, skipped),
    });
    poll.attempt.closed = true;
  } catch (err) {
    if (!(err instanceof SeriesHeldBack)) return failPublish(poll, err);
    // What the poll stored is rolled back. The next one is compared with what it brought.
    await poll.attempt.commit((tx) => noteHeldBack(tx, src.id, err));
    return failHeldBack(poll, err.message);
  }
  const { summary, counts, outcome } = published;
  await finishBoundPublication(poll, published);

  const { pastRollup, turnover } = summary.observations;
  if (turnover && turnover.bytes > 0) {
    const { news: _, ...counted } = turnover;
    coreLog.info(`[ingest] ${src.id} series turnover ${JSON.stringify(counted)}`);
  }
  if (pastRollup > 0) {
    coreLog.warn(`[ingest] ${src.id}: ${pastRollup} reading(s) came too late for the history`);
  }
  const durationMs = Date.now() - poll.start;
  const o = summary.observations;
  coreLog.info(
    `[ingest] ${src.id}: ${stamped.features.length} sites, ${stamped.observations.length} readings ` +
      `(latest ${o.latest}, history ${o.history}, unchanged ${o.unchanged}), ` +
      `${counts.activeEvents} congestion situations in ${durationMs}ms (${poll.steps.describe()})`,
  );
  return {
    count: counts.inserted + counts.updated,
    durationMs,
    outcome,
    activeEvents: counts.activeEvents,
    inserted: counts.inserted,
    updated: counts.updated,
    deleted: counts.deleted,
    rejected: counts.rejected,
    ...skipsOf(skipped),
    ...(pastRollup > 0 ? { pastRollup } : {}),
  };
}

/**
 * The last stages of a features feed's poll: refuse a payload that held bytes
 * but parsed to no feature, or a feature count the shrink tripwire calls
 * suspect; stamp the catalogue's rights on features, readings and offers;
 * publish the complete snapshot.
 */
async function finishFeaturePoll(
  poll: PollContext,
  slot: SlotDescriptor,
  parse: DecodedRecords,
  heldPayload: boolean,
  skipped: SkipCounts,
): Promise<RunResult> {
  const { src, deps } = poll;
  const { completeness } = slotFacts(slot);
  const byReview = completeness.absence === "qualified";
  const reviewed = isReviewed(src, parse);
  const whole = wholeIn(poll, slot, parse);
  // Withdrawing nothing is the operator's choice in the reviewed feed, and the decode's word.
  const nonWithdrawing =
    byReview &&
    parse.featuresComplete === false &&
    Object.values(src.endpoints).some(({ geofa }) => geofa?.nonWithdrawing === true);
  if (byReview && !reviewed && !nonWithdrawing)
    return fail(poll, "failed", "publication qualification required");
  if (parse.qualification === "census" && poll.warning !== undefined) {
    return fail(
      poll,
      "failed",
      "qualified feature snapshot requires successful acquisition of every role",
    );
  }
  // A site left out for its licence was read all the same.
  const unusable = (parse.rejected ?? 0) + skippedRecords(skipped) - (skipped.unlicensed ?? 0);
  const unlicensed = parse.unlicensed?.sites ?? [];
  const saysEmpty =
    parse.qualification === "census" || (byReview && reviewed) || parse.featuresComplete === true;
  const unread = unreadOf(parse);
  let failure: string | undefined;
  if (
    parse.features.length + unlicensed.length === 0 &&
    (unusable > 0 || (heldPayload && !saysEmpty))
  ) {
    // Records read and refused point at a changed field; none refused, at a
    // changed envelope whose records the parser never found.
    const why = skipNote(skipped) || " (no record recognised or skipped)";
    const error = `features feed produced zero features from a non-empty payload${why}`;
    coreLog.warn(`[ingest] ${src.id}: ${error}`);
    if (whole.features && unread.entries > 0 && (await hasStored(poll, "feature"))) {
      // What it lists of the stored ones stands.
      failure = error;
    } else {
      const refused = await fail(
        poll,
        "failed",
        `${error} — skipping the write to keep the last good publication`,
      );
      return { ...refused, rejected: unusable, ...skipsOf(skipped) };
    }
  }
  // The register beside them is news all the same.
  if (statesUnread(poll, parse.observations, unusable, whole.states))
    poll.states = { ...poll.states, confirmed: false };
  if (parse.publication?.sourcePublishedAt !== undefined) {
    if (!poll.statesComplete || poll.warning)
      return fail(poll, "failed", "source-clock snapshot requires successful current roles");
  }
  if (whole.features) {
    const { why } = await heldBack(poll, slot, "feature", "features", parse.features, {
      unread,
      settled: unlicensed.length,
      settledIds: unlicensed,
    });
    if (why !== undefined) return holdBack(poll, why);
  }

  const stampOne = attributionStamp(src, new Date(poll.attempt.at));
  const stamp = (drafts: readonly RecordDraft[]) => drafts.map((d) => stampOne(d));
  const output = {
    ...(parse.publication ? { publication: parse.publication } : {}),
    features: stamp(parse.features),
    observations: stamp(parse.observations),
    offers: stamp(parse.offers),
    ...(parse.offersNamedOnly ? { offersNamedOnly: parse.offersNamedOnly } : {}),
    ...(parse.unlicensed ? { unlicensed: parse.unlicensed } : {}),
  };
  let published: Awaited<ReturnType<typeof publishFeatures>>;
  poll.steps.lap("prepare");
  try {
    published = await publishFeatures(deps.sql, src, {
      output,
      ...(completeness.readings === "covered" ? { covered: { stated: parse.covered } } : {}),
      ...(slot.claims ? { claims: slot.claims } : {}),
      // The counts of a full decode are of sites and prices as well: none tells of a state.
      ...readingInput(poll, skipped, {
        whole: whole.states,
        rejected: parse.rejected ?? 0,
        unread: 0,
      }),
      whole,
      unread,
      stable: keepsIds(slot, src),
      ...(failure === undefined ? {} : { failure }),
      offersLeftOut: poll.offersLeftOut,
      atomicCoherence: slot.coherent === true,
      atomicCandidate: poll.atomicCandidate,
      observationRevisions: parse.observationRevisions,
      ...(poll.warning ? { warning: poll.warning } : {}),
    });
    poll.attempt.closed = true;
  } catch (err) {
    return failPublish(poll, err);
  }
  const { summary, counts, outcome } = published;
  poll.steps.lap("write");
  poll.steps.writeMs = summary.stepsMs;
  logRejections(src.id, summary);
  const settlement = settleReadings(poll, published);

  const durationMs = Date.now() - poll.start;
  coreLog.info(
    `[ingest] ${src.id}: ${output.features.length} features, ${output.observations.length} readings, ` +
      `${output.offers.length} offers (${counts.inserted} inserted, ${counts.updated} updated, ` +
      `${counts.deleted} withdrawn, ${summary.observations.ended} readings ended) in ${durationMs}ms` +
      `${skipNote(skipped)} (${poll.steps.describe()})`,
  );
  return {
    count: counts.inserted + counts.updated,
    durationMs,
    outcome,
    ...(published.failure === undefined ? {} : { error: published.failure }),
    activeEvents: counts.activeEvents,
    inserted: counts.inserted,
    updated: counts.updated,
    deleted: counts.deleted,
    rejected: counts.rejected,
    ...settlement,
    ...skipsOf(skipped),
  };
}

/**
 * The last stages of a poll that read live states alone: stamp the
 * catalogue's rights on the readings and write them, the source's features
 * and offers untouched and nothing withdrawn; the poll is a success of the
 * source like any other. One that lists every state (`statesComplete`) ends
 * the readings it no longer states.
 */
export async function finishStatusPoll(
  poll: PollContext,
  output: StatusOutput,
  statesComplete: boolean,
  skipped: SkipCounts,
): Promise<RunResult> {
  const { src, deps } = poll;
  const unusable = output.rejected + skippedRecords(skipped);
  if (statesUnread(poll, output.observations, unusable, statesComplete)) {
    const refused = await fail(
      poll,
      "failed",
      `no state of the answer could be used${skipNote(skipped)}`,
    );
    return { ...refused, rejected: unusable, ...skipsOf(skipped) };
  }
  const stamp = attributionStamp(src, new Date(poll.attempt.at));
  const observations = output.observations.map((d) => stamp(d));
  let published: Awaited<ReturnType<typeof publishReadings>>;
  poll.steps.lap("prepare");
  try {
    published = await publishReadings(deps.sql, src, {
      observations,
      statesComplete,
      atomicCandidate: poll.atomicCandidate,
      observationRevisions: output.observationRevisions,
      atomicCoherence: slotOf(src).coherent === true,
      ...readingInput(poll, skipped, {
        whole: statesComplete,
        rejected: output.rejected,
        // One of a place that is not stored leaves nothing behind.
        unread: output.rejected - (output.unplaced ?? 0) + skippedRecords(skipped),
      }),
      ...(poll.warning ? { warning: poll.warning } : {}),
    });
    poll.attempt.closed = true;
  } catch (err) {
    return failPublish(poll, err);
  }
  const { summary, counts, outcome } = published;
  poll.steps.lap("write");
  poll.steps.writeMs = summary.stepsMs;
  logRejections(src.id, summary);
  const settlement = settleReadings(poll, published);

  const durationMs = Date.now() - poll.start;
  const o = summary.observations;
  coreLog.info(
    `[ingest] ${src.id}: status only, ${observations.length} readings ` +
      `(latest ${o.latest}, history ${o.history}, unchanged ${o.unchanged}, ended ${o.ended}), ` +
      `${output.rejected} rejected` +
      `${output.unplaced === undefined ? "" : ` (${output.unplaced} unplaced)`} ` +
      `in ${durationMs}ms${skipNote(skipped)} (${poll.steps.describe()})`,
  );
  return {
    count: counts.updated,
    durationMs,
    outcome,
    activeEvents: counts.activeEvents,
    inserted: 0,
    updated: counts.updated,
    deleted: 0,
    rejected: counts.rejected,
    ...settlement,
    ...skipsOf(skipped),
  };
}

/** Validators and the paged base move together. A list that was withheld must be fetched again. */
function settleReadings(
  poll: PollContext,
  { summary, outcome, heard }: Published,
): Pick<RunResult, "withheld" | "acceptedEndpoints"> {
  const { withheld } = summary.observations;
  poll.acceptFetch?.(heard);
  return {
    ...(withheld === undefined ? {} : { withheld: withheld.series }),
    ...(outcome === "partial" ? { acceptedEndpoints: heard.answered } : {}),
  };
}

/** A run result's skip counts, absent when the parse skipped nothing. */
function skipsOf(skipped: SkipCounts): Pick<RunResult, "skipped"> {
  return Object.keys(skipped).length > 0 ? { skipped } : {};
}

/** The skip counts for a poll's log line, as ` (skipped: malformed 2, …)`. */
function skipNote(skipped: SkipCounts): string {
  const parts = Object.entries(skipped).map(([reason, count]) => `${reason} ${count}`);
  return parts.length > 0 ? ` (skipped: ${parts.join(", ")})` : "";
}

/** Bounded per-run counts for a complete-snapshot source. */
function snapshotCounts(
  accounting: NonNullable<DecodedRecords["records"]>,
  unplacedSituations: readonly string[],
  written: readonly RecordDraft[],
): NonNullable<RunResult["snapshot"]> {
  const restrictions = tallyRestrictions(written);
  // The resolver drops situations; the accounting counts records.
  const unplaced = unplacedSituations.reduce(
    (sum, id) => sum + (accounting.situationRecords[id] ?? 1),
    0,
  );
  return {
    inputCount: accounting.inputCount,
    uniqueCount: accounting.uniqueCount,
    accepted: Math.max(0, accounting.accepted - unplaced),
    terminal: accounting.terminal,
    unlocatable: accounting.unlocatable + unplaced,
    duplicates: accounting.duplicates,
    restrictionFacts: restrictions.effects,
    restrictionIssues: restrictions.issues,
  };
}
