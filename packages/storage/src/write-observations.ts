import { seriesKeyOf, validWhilePolled } from "@openconditions/core";
import {
  assertObservationPrecision,
  contentHasher,
  observationSealer,
} from "@openconditions/model";
import { admitHistory } from "./observation-partitions.js";
import { receiptCache } from "./observation-receipts.js";
import {
  keyString,
  type ObservationCounts,
  type ObservationWriteContext,
  type PendingSeries,
  type Rec,
  restatesDigest,
  type Seal,
  startOf,
  type Transient,
  withoutValidity,
} from "./observation-rows.js";
import { SERIES_PER_SLICE, writeSeries } from "./observation-series-write.js";
import { writeTransient } from "./observation-transient.js";
import { pause, RECORDS_PER_TURN } from "./pause.js";
import type { SourcePublication } from "./publication.js";
import { foreignDraft } from "./record-ownership.js";
import { stepTimer } from "./steps.js";
import type { Rejection } from "./write-records.js";

export {
  type EndedSeries,
  type ObservationCounts,
  type ObservationWriteContext,
  type PollRef,
  SERIES_COLUMNS,
  SERIES_KEY,
  seriesRowOf,
} from "./observation-rows.js";
export { endUnrestatedTransient, endUnstatedSeries } from "./observation-series-end.js";

/**
 * Writes one source's observations: each reading moves its series' latest
 * row when it is newer (or corrects the reading in effect), and is kept as history as its property says — every
 * reading, only changes (`changeOnly`), or none (`latestOnly`, on-demand
 * rows, and readings about a component of a property that keeps no
 * component history). A reading identical to its series' latest is not
 * written at all, nor is a reading of a change-only property whose result
 * is the one in effect before it (its series' latest, or the poll's own
 * earlier reading): its series keeps its row and the time its result was
 * stated. A bulk feed's reading of a change-only property is stored without
 * its `validUntil`: it holds while its source polls (`withPolledValidity`,
 * when read). A history reading in a period the property's rollup has
 * already closed is refused and counted (`pastRollup`).
 * A reading its series' retention window or the partition look-ahead does
 * not reach is counted and kept from history; it still updates the latest
 * row when it is the newest. `stage` says whether the inputs are drafts to
 * seal here or records another instance already sealed.
 * A reading of a transient property is appended apart from the rest
 * (`writeTransient`): its series is never compared with what is stored.
 * With a latest cache (`ctx.latestCache`), a series whose reading the cache
 * shows unchanged is checked against its row rather than read back
 * (`cachedUnchanged`), and the cache learns what the write leaves.
 */
export async function writeObservationsIn(
  publication: SourcePublication,
  sourceId: string,
  drafts: readonly Rec[],
  ctx: ObservationWriteContext,
  rejected: Rejection[],
): Promise<ObservationCounts> {
  const { tx } = publication;
  const counts: ObservationCounts = {
    latest: 0,
    history: 0,
    kept: 0,
    unchanged: 0,
    outsideRetention: 0,
    pastRollup: 0,
    erased: 0,
    ended: 0,
  };
  if (drafts.length === 0) return counts;

  const lap = stepTimer(ctx.stepsMs);
  const pending = new Map<string, PendingSeries>();
  const transient = new Map<string, Transient>();
  const erasures = await publication.erasures();
  let frontiers: Map<string, number> | undefined;
  const checked = new Set<string>();
  let handled = 0;
  for (const input of drafts) {
    if (++handled % RECORDS_PER_TURN === 0) await pause();
    const id = typeof input["id"] === "string" ? input["id"] : undefined;
    const code = input["property"];
    const property = typeof code === "string" ? ctx.registry.property(code) : undefined;
    const retention = property?.retention;
    const period = retention?.rollup?.period;
    const measured =
      period &&
      ctx.keepsHistory !== false &&
      !retention?.latestOnly &&
      !input["forecast"] &&
      (input["provenance"] as Rec | undefined)?.["accessMode"] === "bulk" &&
      (retention?.componentHistory !== false ||
        (input["subject"] as Rec | undefined)?.["componentKey"] === undefined);
    if (measured && property && !checked.has(property.code)) {
      frontiers = await admitHistory(
        tx,
        period,
        retention?.rawDays,
        Date.parse(ctx.now),
        frontiers,
      );
      checked.add(property.code);
    }
    try {
      const foreign = foreignDraft(input, "observation", sourceId, ctx.instanceId);
      if (foreign !== undefined) throw new TypeError(foreign);
      if (erasures.concern(input)) {
        counts.erased++;
        continue;
      }
      assertObservationPrecision(input);
      // Its source's polling, read with it, is how long such a reading holds.
      const draft =
        input["validUntil"] !== undefined && validWhilePolled(ctx.registry, input)
          ? withoutValidity(input)
          : input;
      const key = seriesKeyOf(draft);
      const k = keyString(key);
      if (measured && startOf(draft) < (frontiers?.get(period) ?? -Infinity)) {
        counts.pastRollup++;
        continue;
      }
      if (property?.transient) {
        // One statement may not write a row twice: a poll's later reading of
        // a series stands for its earlier ones.
        const earlier = transient.get(k);
        if (earlier !== undefined) counts.unchanged++;
        if (earlier === undefined || startOf(draft) >= startOf(earlier.draft)) {
          transient.set(k, { draft, property });
        }
        continue;
      }
      const entry = pending.get(k) ?? { key, drafts: [] };
      entry.drafts.push(draft);
      pending.set(k, entry);
    } catch (err) {
      rejected.push({
        class: "observation",
        id,
        issues: [{ path: [], code: "custom", message: (err as Error).message }],
      });
    }
  }

  lap("readings/group");
  if (ctx.stableSeries !== undefined)
    counts.turnover = { births: 0, overlap: 0, descriptors: 0, receipts: 0, bytes: 0 };
  const population = new Map<string, { births: number; overlap: number }>();
  const receipts = receiptCache(counts.turnover);
  const seal: Seal = observationSealer(ctx.registry, {
    instanceId: ctx.instanceId,
    revision: 1,
    recordedAt: ctx.now,
  });
  const hash = contentHasher();
  const cache = ctx.latestCache;
  const restates = restatesDigest();
  const write = {
    publication,
    sourceId,
    ctx,
    rejected,
    seal,
    hash,
    cache,
    restates,
    counts,
    lap,
    receipts,
    population,
  };
  let slice: [string, PendingSeries][] = [];
  for (const entry of pending) {
    slice.push(entry);
    if (slice.length === SERIES_PER_SLICE) {
      await writeSeries(write, slice);
      slice = [];
    }
  }
  if (slice.length > 0) await writeSeries(write, slice);
  // Publication still owns the source lock. Abort the whole candidate,
  // including withdrawals, before its status or any reading becomes visible.
  // Expiry and explicit removals continue independently of this check.
  if (ctx.stableSeries && counts.turnover) {
    for (const [property, { births, overlap }] of population) {
      if (births < 2 || births <= overlap) continue;
      const [row] = await tx<{ held: number }[]>`SELECT count(*)::int - ${births}::int AS held
        FROM conditions.observation_latest
       WHERE source_id=${sourceId} AND property=${property}
         AND access_mode='bulk' AND subject_kind='feature' AND NOT (reading ? 'forecast')
         AND template #>> '{provenance,origin}'='feed'`;
      const held = row?.held ?? 0;
      const replaced = Math.min(held - overlap, births);
      if (replaced >= 2 && 2 * replaced > held) {
        throw new Error(
          `Held back ${property} series turnover, ${births} new, ${overlap} of ${held} retained, ${counts.turnover.bytes} new metadata bytes`,
        );
      }
    }
  }
  await writeTransient(
    publication,
    sourceId,
    [...transient.values()],
    ctx,
    counts,
    rejected,
    seal,
    receipts,
  );
  lap("readings/transient");
  return counts;
}
