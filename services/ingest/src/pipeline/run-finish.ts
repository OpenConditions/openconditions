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
import { isDbTimeout, noteShrink, type WriteSummary } from "@openconditions/storage";
import { WorkSuperseded } from "../authority/permit.js";
import { slotOf } from "../domains.js";
import { loadBaselineMap } from "./baseline-store.js";
import { bindRecords } from "./bind-records.js";
import { leftOutOf, narrowed } from "./narrow.js";
import {
  attributionStamp,
  changedSituations,
  logRejections,
  publishFeatures,
  publishFlows,
  publishReadings,
  publishSituations,
  stampAttribution,
  writeModel,
} from "./publish.js";
import { resolveOpenLr } from "./resolve.js";
import { tallyRestrictions } from "./restriction-tally.js";
import type { PollContext, RunResult } from "./run-types.js";
import { getLastRowCount } from "./source-status.js";

/**
 * Ratio (0-1) of an event feed's previous `source_status.last_row_count` that
 * its fresh count must exceed, or the write is skipped as a suspected
 * partial-failure wipe rather than applied, until consecutive complete polls
 * have kept stating the shrink for long enough (see the shrink tripwire below).
 * Default 0: conservative, only guards the unambiguous drop-to-zero case (a
 * fresh count of exactly 0 while the previous cycle had rows) — a feed whose
 * count merely shrinks while staying above zero is written as-is, since a
 * smaller-but-nonempty count is often a legitimate falling event count, not a
 * partial parse. Raise it (e.g. "0.1") via env to also guard partial drops.
 * A `""` value (Compose's `${VAR:-}` unset-injection) is treated as absent,
 * matching the repo's other env-tunable readers (see guardOptionsFromEnv).
 * Read fresh on every call (same per-call env-read path as
 * `guardOptionsFromEnv`), not cached at module load, so the env var takes
 * effect without a process restart.
 */
function shrinkTripwireRatioFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO"];
  if (raw == null || raw === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

interface Shrunk {
  previous: number;
  ratio: number;
  /** Consecutive complete polls that stated the shrink, this one included. */
  polls: number;
}

/**
 * The shrink tripwire: the previous count, the ratio and how many complete
 * polls in a row stated the shrink when a fresh count of a complete snapshot
 * does not exceed that share of the source's last published row count, else
 * undefined. A shrink the source's complete polls keep stating takes effect
 * ({@link noteShrink}): the poll that confirms it publishes.
 */
async function shrinkTripped(poll: PollContext, fresh: number): Promise<Shrunk | undefined> {
  const { sql } = poll.deps;
  const sourceId = poll.src.id;
  const now = poll.deps.now();
  const ratio = shrinkTripwireRatioFromEnv();
  const previous = await getLastRowCount(sql, sourceId);
  if (previous == null || previous <= 0 || fresh > previous * ratio) return undefined;
  const shrink = await poll.attempt.commit((tx) =>
    noteShrink(tx, sourceId, "records", { stated: fresh, held: previous, now }),
  );
  if (!shrink.confirmed) return { previous, ratio, polls: shrink.polls };
  coreLog.warn(
    `[ingest] ${sourceId}: ${shrink.polls} complete polls since ${shrink.since} state ` +
      `${fresh} of ${previous} records; publishing the shrink`,
  );
  return undefined;
}

/** Fails a poll the shrink tripwire stopped, keeping the last good publication. */
function failShrunk(
  poll: PollContext,
  what: string,
  unit: string,
  fresh: number,
  { previous, ratio, polls }: Shrunk,
): Promise<RunResult> {
  const error =
    `${what} feed shrank from ${previous} to ${fresh} ${unit} ` +
    `(tripwire ratio ${ratio}, ${polls} poll(s) in a row) — skipping the write to avoid a ` +
    "suspected partial-failure wipe";
  coreLog.warn(`[ingest] ${poll.src.id}: ${error}`);
  return fail(poll, "error", error);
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
    ...(answered ? { publicationFresh: false } : {}),
    durationMs: Date.now() - poll.start,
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
  if (err instanceof WorkSuperseded) throw err;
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

function publicationInput(poll: PollContext, skipped: SkipCounts) {
  return {
    ...skipsOf(skipped),
    poll: poll.identity,
    durationMs: Date.now() - poll.start,
    now: poll.deps.now(),
    model: writeModel(poll.deps.model),
    statesConfirmed: poll.states.confirmed || poll.session !== undefined,
    ...(poll.session ? { session: poll.session } : {}),
  };
}

/** The event or flow publication has committed and closed its attempt. */
async function finishBoundPublication(poll: PollContext, summary: WriteSummary): Promise<void> {
  poll.steps.lap("write");
  poll.steps.writeMs = summary.stepsMs;
  logRejections(poll.src.id, summary);
  poll.acceptFetch?.();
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
    ? finishFlowPoll(
        poll,
        {
          features: parse.features,
          observations: parse.observations,
          situations: parse.situations,
          ...(parse.featuresComplete === true ? { featuresComplete: true } : {}),
        },
        slot,
        skipped,
      )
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
  );
  const accounting = parse.records;
  // A situation the resolver could not place is unlocatable only when the
  // resolver itself did not fail: a transport/validation failure means we do
  // not know where it is, which is a whole-source failure, not a disposition.
  const unlocatableSituations =
    accounting === undefined
      ? undefined
      : [...new Set([...accounting.unlocatableSituations, ...(failed > 0 ? [] : unlocatable)])];
  // For an accounted snapshot the record accounting — not the raw input count —
  // decides whether an empty result is real: a snapshot of only terminal or
  // unplaceable records legitimately publishes no situations.
  const zeroResult =
    accounting === undefined
      ? (inspection?.inputRecords ?? 0) > 0 && resolved.length === 0
      : accounting.accepted > 0 && resolved.length === 0 && unlocatable.length === 0;
  if (failed > 0) return fail(poll, "failed", `OpenLR resolution failed for ${failed} request(s)`);
  if (zeroResult) {
    return fail(poll, "failed", "structurally non-empty snapshot produced zero usable situations");
  }
  // Records the parser read but could not use. An accounted snapshot that
  // kept none of them says nothing about what is current (a publisher that
  // changed its shape): publishing it would withdraw the last publication.
  // Terminal records do not change that, since some feeds always carry them
  // (a type left to another feed); what stands is bounded by its records'
  // own expiry. Nor do records the accounting holds as unlocatable (a DATEX
  // record with only an Alert-C location), which keep their situations
  // published; a record dropped for want of geometry that the accounting does
  // not hold that way counts among the unusable ones.
  const parseRejected = (parse.rejected ?? 0) + skippedRecords(skipped);
  const unusable = parseRejected - Math.min(skipped.no_geometry ?? 0, accounting?.unlocatable ?? 0);
  if (accounting !== undefined && accounting.accepted === 0 && unusable > 0) {
    const refused = await fail(
      poll,
      "failed",
      `every usable record of the snapshot was rejected (${unusable})`,
    );
    return { ...refused, rejected: parseRejected, ...skipsOf(skipped) };
  }
  const polledAt = new Date(poll.attempt.at);
  const situations = resolved.map((draft) => stampAttribution(draft, src, polledAt));

  const whole =
    slotFacts(slot).completeness.absence !== "kept" && (parse.situationsComplete ?? true);
  // Shrink tripwire: a complete snapshot withdraws every situation it does not
  // hold, so a suspiciously shrunk fresh set is as dangerous as a parse error.
  // An accounted snapshot needs no ratio heuristic: every input record has an
  // explicit disposition, and the unlocatable check inside the publication
  // transaction protects a still-published record.
  const accounted = accounting !== undefined || poll.session?.accounted === true;
  if (whole && !accounted && !inspection?.completeEmpty) {
    const shrunk = await shrinkTripped(poll, situations.length);
    if (shrunk) return failShrunk(poll, "event", "situations", situations.length, shrunk);
  }

  const rejected = dropped + parseRejected;
  let published: Awaited<ReturnType<typeof publishSituations>>;
  poll.steps.lap("prepare");
  try {
    published = await publishSituations(deps.sql, src, {
      situations,
      ...(poll.window ? { window: poll.window, bulletin: parse.bulletin } : {}),
      situationsComplete: whole,
      sourcePublishedAt: parse.situationsPublishedAt,
      atomicCandidate: poll.atomicCandidate,
      clocks: parse.clocks,
      ...(unlocatableSituations
        ? {
            unlocatable: unlocatableSituations,
            unlocatableRecords: accounting?.unlocatableRecords ?? [],
          }
        : {}),
      rejected,
      ...publicationInput(poll, skipped),
    });
    // The publication's transaction closed the attempt with the poll's success.
    poll.attempt.closed = true;
  } catch (err) {
    return failPublish(poll, err);
  }
  const { summary, outcome } = published;
  await finishBoundPublication(poll, summary);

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
    activeEvents: situations.length - summary.rejected.length,
    inserted: c.created + c.restored,
    updated: c.updated,
    deleted: c.withdrawn,
    rejected: rejected + summary.rejected.length,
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
  parse: FlowOutput,
  slot: SlotDescriptor,
  skipped: SkipCounts,
): Promise<RunResult> {
  if (slot.atomicMeasurements && skippedRecords(skipped) > 0) {
    return fail(poll, "error", "atomic measurements: malformed source records");
  }
  const { completeness, update } = slotFacts(slot);
  const { src, deps } = poll;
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
  if (output.observations.length === 0 && completeness.empty === "answer") {
    await poll.recordStatus({
      freshnessWindowSec: src.freshnessWindowSec,
      outcome: "complete_empty",
      ...skipsOf(skipped),
      attemptAt: poll.identity.at,
      networkValidated: true,
      publicationFresh: poll.states.confirmed,
      durationMs: Date.now() - poll.start,
      ...(poll.warning ? { error: poll.warning } : {}),
    });
    poll.acceptFetch?.();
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
    const error = `flow feed produced zero measurements this cycle — skipping the write to keep the last good publication`;
    coreLog.warn(`[ingest] ${src.id}: ${error}`);
    return fail(poll, "error", error);
  }
  if (output.featuresComplete) {
    const shrunk = await shrinkTripped(poll, output.features.length);
    if (shrunk) return failShrunk(poll, "flow", "features", output.features.length, shrunk);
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
      situationsComplete: baselinesLoaded,
      featuresComplete: output.featuresComplete === true,
      restatesTransient: update.transient === "restated" && poll.statesComplete,
      atomic: slot.atomicMeasurements === true,
      ...(left?.history ? { keepsHistory: false } : {}),
      rejected: skippedRecords(skipped),
      ...publicationInput(poll, skipped),
    });
    poll.attempt.closed = true;
  } catch (err) {
    return failPublish(poll, err);
  }
  const { summary, counts, outcome } = published;
  await finishBoundPublication(poll, summary);

  const { pastRollup } = summary.observations;
  if (pastRollup > 0) {
    coreLog.warn(`[ingest] ${src.id}: ${pastRollup} reading(s) arrived after their rollup closed`);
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
  // Withdrawing nothing is the operator's choice in the reviewed feed, and the decode's word.
  const nonWithdrawing =
    byReview &&
    parse.featuresComplete === false &&
    Object.values(src.endpoints).some(({ geofa }) => geofa?.nonWithdrawing === true);
  if (byReview && parse.qualification !== "reviewed" && !nonWithdrawing)
    return fail(poll, "failed", "publication qualification required");
  if (parse.qualification === "census" && poll.warning !== undefined) {
    return fail(
      poll,
      "failed",
      "qualified feature snapshot requires successful acquisition of every role",
    );
  }
  if (
    heldPayload &&
    parse.features.length === 0 &&
    parse.qualification !== "census" &&
    !(byReview && parse.qualification === "reviewed") &&
    parse.featuresComplete !== true
  ) {
    // Records read and refused point at a changed field; none refused, at a
    // changed envelope whose records the parser never found.
    const why = skipNote(skipped) || " (no record recognised or skipped)";
    const error = `features feed produced zero features from a non-empty payload${why} — skipping the write to keep the last good publication`;
    coreLog.warn(`[ingest] ${src.id}: ${error}`);
    const refused = await fail(poll, "failed", error);
    return { ...refused, rejected: skippedRecords(skipped), ...skipsOf(skipped) };
  }
  if (parse.publication?.sourcePublishedAt !== undefined) {
    if (!poll.statesComplete || poll.warning)
      return fail(poll, "failed", "source-clock snapshot requires successful current roles");
  }
  const shrunk =
    parse.featuresComplete === false ||
    (parse.featuresComplete === true && parse.features.length === 0)
      ? undefined
      : await shrinkTripped(poll, parse.features.length);
  if (shrunk) return failShrunk(poll, "features", "features", parse.features.length, shrunk);

  const stampOne = attributionStamp(src, new Date(poll.attempt.at));
  const stamp = (drafts: readonly RecordDraft[]) => drafts.map((d) => stampOne(d));
  const output = {
    ...(parse.publication ? { publication: parse.publication } : {}),
    featuresComplete: completeness.absence === "kept" ? false : parse.featuresComplete,
    features: stamp(parse.features),
    observations: stamp(parse.observations),
    offers: stamp(parse.offers),
    ...(parse.offersNamedOnly ? { offersNamedOnly: parse.offersNamedOnly } : {}),
  };
  let published: Awaited<ReturnType<typeof publishFeatures>>;
  poll.steps.lap("prepare");
  try {
    published = await publishFeatures(deps.sql, src, {
      output,
      ...(completeness.readings === "covered" ? { covered: { stated: parse.covered } } : {}),
      ...(slot.claims ? { claims: slot.claims } : {}),
      rejected: (parse.rejected ?? 0) + skippedRecords(skipped),
      ...publicationInput(poll, skipped),
      statesComplete: poll.statesComplete && parse.featuresComplete !== false,
      offersLeftOut: poll.offersLeftOut,
      featuresComplete: output.featuresComplete,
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
  // While a shrink of the series is unconfirmed, the next poll fetches anew
  // rather than conditionally: a not-modified answer would state nothing, and
  // so never confirm it. One then means the last answer that did not shrink.
  if (summary.observations.withheld === undefined) poll.acceptFetch?.();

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
    activeEvents: counts.activeEvents,
    inserted: counts.inserted,
    updated: counts.updated,
    deleted: counts.deleted,
    rejected: counts.rejected,
    ...(summary.observations.withheld === undefined
      ? {}
      : { withheld: summary.observations.withheld }),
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
      rejected: output.rejected + skippedRecords(skipped),
      ...publicationInput(poll, skipped),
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
  // As for a full poll: the validators of an unconfirmed shrink are not kept,
  // so that the same answer is read again rather than called not modified.
  if (summary.observations.withheld === undefined) poll.acceptFetch?.();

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
    ...skipsOf(skipped),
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
