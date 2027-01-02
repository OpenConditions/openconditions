import { historyRowOf, templateHash, templateOf, validWhilePolled } from "@openconditions/core";
import {
  historyEligible,
  jcs,
  type PropertyEntry,
  type ValidationResult,
} from "@openconditions/model";
import { insertRows, upsertClause } from "./bulk.js";
import type { LatestCacheWrite } from "./latest-cache.js";
import { pinDescriptors } from "./observation-descriptors.js";
import { cachedUnchanged, type LatestLookup, loadLatest } from "./observation-latest-lookup.js";
import { partitionCoverage, retentionDaysOf } from "./observation-partitions.js";
import {
  captureContributorReceipts,
  type ReceiptAcquisition,
  type ReceiptCache,
} from "./observation-receipts.js";
import {
  creditProvenance,
  effectiveFrom,
  HISTORY_CHANGED,
  HISTORY_COLUMNS,
  HISTORY_KEY,
  historyRowKey,
  instantKey,
  type Latest,
  type ObservationCounts,
  type ObservationWriteContext,
  type PendingSeries,
  READING_COLUMNS_OF_LATEST,
  type Rec,
  type RestatesDigest,
  SERIES_COLUMNS,
  SERIES_KEY,
  type Seal,
  sameResult,
  seriesRowKey,
  seriesRowOf,
  startOf,
} from "./observation-rows.js";
import { noteNews, populationFor, productOf } from "./observation-turnover.js";
import { pause, RECORDS_PER_TURN } from "./pause.js";
import type { SourcePublication } from "./publication.js";
import { moveDeadlines, updateSeries, upsertSeries } from "./published-rows.js";
import { expiryOf } from "./record-rows.js";
import { carriedUntil, earlierDeadline, isBulk } from "./unconfirmed.js";
import type { Rejection } from "./write-records.js";

/**
 * Series a write compares and writes at a time. A poll of a large sensor
 * network holds hundreds of thousands of readings; sealed, compared with
 * their series and turned into rows all at once, they outgrow the heap.
 */
export const SERIES_PER_SLICE = 1000;

/** What one write of a source's series uses throughout. */
export interface SeriesWrite {
  publication: SourcePublication;
  sourceId: string;
  ctx: ObservationWriteContext;
  rejected: Rejection[];
  seal: Seal;
  /** The write's `contentHash`, hashing what its drafts share once. */
  hash: (draft: Rec) => string;
  /** What earlier polls left in the series' rows, when the write keeps such a cache. */
  cache: LatestCacheWrite | undefined;
  restates: RestatesDigest;
  counts: ObservationCounts;
  /** Ends the stage under way (`readings/<stage>`). */
  lap: (stage: string) => void;
  receipts: ReceiptCache;
  /** From when on a property's readings are kept as history: what began before is rolled up. */
  historyFrom: (property: PropertyEntry) => number;
}

/** Writes the readings of a slice of a write's series, keyed as `keyString` keys them. */
export async function writeSeries(
  write: SeriesWrite,
  slice: readonly (readonly [string, PendingSeries])[],
): Promise<void> {
  const { publication, sourceId, ctx, rejected, seal, cache, counts, lap } = write;
  const { hash: hashOf, receipts } = write;
  const { tx } = publication;
  const now = Date.parse(ctx.now);
  const covers = partitionCoverage(ctx.registry, now);
  const hashes = new Map<Rec, string>();
  let cached = new Set<string>();
  if (cache !== undefined) {
    cached = await cachedUnchanged(
      { tx, ctx, cache, hash: hashOf, restates: write.restates },
      slice,
      hashes,
    );
    counts.unchanged += cached.size;
    lap("readings/cached");
  }
  const looked = cached.size === 0 ? slice : slice.filter(([k]) => !cached.has(k));
  // A matching template hash proves that the stored credit is the credit
  // this incoming record already carries. Keep the database's hash as the
  // fence; a mismatch still reads the stored template. Preparing one seal
  // per series here avoids fetching static TOAST data on every sensor poll.
  // A failed seal is only reported below if comparison would write it, so
  // unchanged drafts retain their existing skip/rejection behavior.
  const prepared = new Map<Rec, ValidationResult>();
  const lookups: LatestLookup[] = [];
  for (const [, p] of looked) {
    const draft = p.drafts[0];
    if (draft === undefined) continue;
    let hash: string;
    try {
      hash = hashes.get(draft) ?? hashOf(draft);
    } catch {
      // The comparison reports the bad draft. Its siblings still need the held row.
      lookups.push({ key: p.key });
      continue;
    }
    hashes.set(draft, hash);
    const sealed = seal(draft, hash);
    prepared.set(draft, sealed);
    lookups.push({
      key: p.key,
      ...(sealed.ok
        ? {
            templateHash: templateHash(templateOf(sealed.value)),
            credit: creditProvenance(sealed.value),
          }
        : {}),
    });
  }
  const latest = await loadLatest(tx, lookups);
  lap("readings/lookup");
  const bySeries = new Map<string, Rec[]>();
  const expiryMoved = new Map<number, string | null>();
  const unconfirmed: Latest[] = [];
  let handled = 0;
  for (const [k, { drafts: series }] of looked) {
    const held = latest.get(k);
    // A polled feed's change-only series takes a reading only where its
    // result changes: one restating the result in effect before it, or one
    // older than the state in effect, is not written at all. A crowd report
    // is a claim of its own, an on-demand answer states its own lifetime.
    const first = series[0];
    if (first === undefined) continue;
    const polled = validWhilePolled(ctx.registry, first);
    if (polled) series.sort((a, b) => startOf(a) - startOf(b));
    // A series a complete poll ended, or whose site this poll changed (moved,
    // credited anew), takes its reading again.
    const subject = first["subject"] as Rec;
    const renewed =
      polled &&
      held !== undefined &&
      (held.ended || ctx.changedFeatures?.has(subject["featureId"] as string) === true);
    let inEffect = renewed ? undefined : held?.result;
    let inEffectHash = renewed ? undefined : held?.content_hash;
    let inEffectAt = renewed ? -Infinity : (held?.effective_from.getTime() ?? -Infinity);
    let inEffectProvenance = renewed ? null : (held?.credit_provenance ?? null);
    let inEffectBaseline = renewed ? null : (held?.baseline ?? null);
    // Whether any draft of the series could be read, and whether one could not.
    let confirmed = false;
    let refused = false;
    for (const draft of series) {
      if (++handled % RECORDS_PER_TURN === 0) await pause();
      let hash: string;
      try {
        hash = hashes.get(draft) ?? hashOf(draft);
      } catch (error) {
        rejected.push({
          class: "observation",
          id: typeof draft["id"] === "string" ? draft["id"] : undefined,
          issues: [{ path: [], code: "custom", message: (error as Error).message }],
        });
        refused = true;
        continue;
      }
      // A peer's record that states a validity ends its series there: a change.
      // Merged credit is outside the content hash, including on an equal-time correction.
      const identical = inEffectHash === hash;
      const restated =
        polled &&
        inEffect !== undefined &&
        (identical ||
          (draft["validUntil"] === undefined &&
            sameResult(inEffect, draft["result"]) &&
            sameResult(inEffectBaseline, draft["baseline"] ?? null))) &&
        sameResult(inEffectProvenance, creditProvenance(draft));
      const superseded =
        polled && held !== undefined && !renewed && startOf(draft) < held.effective_from.getTime();
      if (
        (!polled && identical && sameResult(inEffectProvenance, creditProvenance(draft))) ||
        restated ||
        superseded
      ) {
        counts.unchanged++;
        confirmed ||= !superseded;
        // A reading fetched again keeps its row; only the expiry its source now states moves.
        if (
          held !== undefined &&
          !superseded &&
          (held.content_hash === hash || inEffect === held.result) &&
          expiryOf(draft) !== (held.expires_at?.getTime() ?? null)
        ) {
          expiryMoved.set(
            held.series_id,
            ((draft["freshness"] as Rec | undefined)?.["expiresAt"] as string | undefined) ?? null,
          );
        }
        continue;
      }
      const sealed = prepared.get(draft) ?? seal(draft, hash);
      if (!sealed.ok) {
        rejected.push({ class: "observation", id: draft["id"] as string, issues: sealed.issues });
        refused = true;
        continue;
      }
      confirmed = true;
      // An older quantity reading belongs in history but cannot replace the
      // state in effect. Equal instants are corrections, in incoming order.
      if (startOf(draft) >= inEffectAt) {
        inEffect = draft["result"];
        inEffectHash = hash;
        inEffectAt = startOf(draft);
        inEffectProvenance = creditProvenance(sealed.value);
        inEffectBaseline = sealed.value["baseline"] ?? null;
      }
      const records = bySeries.get(k) ?? [];
      records.push(sealed.value);
      bySeries.set(k, records);
    }
    if (refused && !confirmed && held !== undefined && isBulk(first)) unconfirmed.push(held);
  }
  lap("readings/compare");

  const until =
    unconfirmed.length > 0 ? await carriedUntil(tx, sourceId, "observation") : undefined;
  if (until !== undefined)
    for (const held of unconfirmed)
      expiryMoved.set(held.series_id, earlierDeadline(held.expires_at, until));

  await moveDeadlines(
    publication,
    sourceId,
    "observation_latest",
    [...expiryMoved].map(([key, expiresAt]) => ({ key, expiresAt })),
    ctx.now,
  );
  lap("readings/restated");

  const acquisitions: ReceiptAcquisition[] = [];
  const seriesRows: Rec[] = [];
  const readingRows: Rec[] = [];
  // The whole row of a series written by its reading alone, should its row have gone.
  const wholeRowOf = new Map<number, () => Rec>();
  const history: { key: string; row: Rec; record: Rec }[] = [];
  // The history row of the reading each series' latest row takes, if it has one.
  const newestHistoryOf = new Map<string, Rec>();
  // The reading each series' latest row takes.
  const newestOf = new Map<string, { record: Rec; templateHash: string }>();
  for (const [k, records] of bySeries) {
    records.sort((a, b) => startOf(a) - startOf(b));
    const firstRecord = records[0];
    if (firstRecord === undefined) continue;
    const property = ctx.registry.property(firstRecord["property"] as string);
    if (property === undefined) {
      throw new Error(`Unknown observation property: ${String(firstRecord["property"])}`);
    }
    const prev = latest.get(k);
    let result = prev?.result;
    let resultProvenance = prev?.credit_provenance;
    let since = prev?.since_at.toISOString();
    let newest: Rec | undefined;
    // A lane's or a vehicle class's readings of a property that keeps no
    // component history move the latest row only: the site's own series
    // carries the history, at a fraction of the rows.
    const component = (firstRecord["subject"] as Rec)["componentKey"] !== undefined;
    const retentionDays =
      ctx.keepsHistory === false || (component && property.retention?.componentHistory === false)
        ? undefined
        : retentionDaysOf(property);
    for (const record of records) {
      const effective = effectiveFrom(record);
      const current = prev === undefined || Date.parse(effective) >= prev.effective_from.getTime();
      if (current && newest === undefined && prev !== undefined) {
        // Historical inserts precede the held reading. Start the live run from that reading.
        result = prev.result;
        resultProvenance = prev.credit_provenance;
      }
      const changed = result === undefined || !sameResult(result, record["result"]);
      const creditChanged = !sameResult(resultProvenance ?? null, creditProvenance(record));
      // A changed reading of the instant in effect is a correction of it (a
      // baseline applied later, a source revising its value): it replaces it.
      if (current) {
        if (changed) since = effective;
        newest = { ...record, sinceAt: since };
        newestHistoryOf.delete(k);
      }
      if (
        retentionDays !== undefined &&
        historyEligible(record as unknown as Parameters<typeof historyEligible>[0]) &&
        (changed || creditChanged || !property.retention?.changeOnly)
      ) {
        // A forecast is no measurement: no rollup counts it.
        if (record["forecast"] === undefined && startOf(record) < write.historyFrom(property)) {
          counts.pastRollup++;
        } else if (covers(retentionDays, startOf(record))) {
          const row = {
            retention_days: retentionDays,
            // Poll attempts outlive finite history only; a keep-everything row
            // keeps its payload hash itself.
            ...historyRowOf(record, property.result, retentionDays > 0 ? ctx : {}),
          };
          history.push({ key: k, row, record });
          if (current) newestHistoryOf.set(k, row);
          acquisitions.push({ row, provenance: record["provenance"] as Rec, history: true });
        } else {
          counts.outsideRetention++;
        }
      }
      result = record["result"];
      resultProvenance = creditProvenance(record);
    }
    if (newest !== undefined) {
      const row = seriesRowOf(newest, property, retentionDays, ctx.now, prev?.template_hash);
      newestOf.set(k, { record: newest, templateHash: row["template_hash"] as string });
      acquisitions.push({ row, provenance: newest["provenance"] as Rec });
      if (row["template"] === null && prev !== undefined) {
        row["series_id"] = prev.series_id;
        readingRows.push(row);
        const record = newest;
        wholeRowOf.set(Number(prev.series_id), () => ({
          ...seriesRowOf(record, property, retentionDays, ctx.now),
          contributor_receipt_id: row["contributor_receipt_id"],
        }));
      } else {
        seriesRows.push(row);
      }
    }
  }
  lap("readings/rows");

  await captureContributorReceipts(tx, acquisitions, ctx.now, receipts);
  lap("readings/receipts");

  const returning = "series_id, subject_key, property, qualifier_key, source_id";
  type Written = { series_id: number; bytes?: number } & Record<
    "subject_key" | "property" | "qualifier_key" | "source_id",
    string
  >;
  const upsert = async (rows: readonly Rec[]) =>
    (
      await upsertSeries<Written>(publication, sourceId, SERIES_KEY, SERIES_COLUMNS, rows, {
        // A moved speed site keeps its series ID and history. Fence the
        // previous location out of new road profiles without deleting history.
        // Reading-only updates never write the template or this boundary.
        set: `location_changed_at = CASE WHEN excluded.property='traffic.speed'
          AND (observation_latest.template->'location') IS DISTINCT FROM (excluded.template->'location')
          THEN GREATEST(observation_latest.location_changed_at,excluded.effective_from)
          ELSE observation_latest.location_changed_at END`,
        returning: counts.turnover
          ? `${returning}, pg_column_size(observation_latest) AS bytes`
          : returning,
      })
    ).rows;
  // A series whose template did not change: only its reading moves.
  const { rows: moved } = await updateSeries<Written>(
    publication,
    sourceId,
    READING_COLUMNS_OF_LATEST,
    readingRows,
    returning,
  );
  // A row removed since it was read (an operator, a purge) has nothing to
  // move: its series is written whole again, under a new series id.
  const movedIds = new Set(moved.map((w) => Number(w.series_id)));
  const gone: Rec[] = [];
  for (const r of readingRows) {
    const id = Number(r["series_id"]);
    if (movedIds.has(id)) continue;
    const buildWhole = wholeRowOf.get(id);
    if (buildWhole !== undefined) gone.push(buildWhole());
  }
  const written = [...(await upsert([...seriesRows, ...gone])), ...moved];
  counts.latest += written.length;
  lap("readings/latest");
  const ids = new Map([...latest].map(([k, l]) => [k, l.series_id]));
  const writtenIds = new Map<string, number>();
  const revised = new Set<string>();
  for (const w of written) {
    const k = seriesRowKey(w, w.source_id);
    ids.set(k, Number(w.series_id));
    writtenIds.set(k, Number(w.series_id));
    if (counts.turnover && w.bytes !== undefined) {
      const { news } = counts.turnover;
      counts.turnover.bytes += w.bytes;
      if (latest.has(k)) {
        revised.add(k);
        noteNews(news, `${k}\u0000${newestOf.get(k)?.templateHash ?? ""}`);
      } else noteNews(news, k);
    }
  }
  if (counts.turnover) {
    // Use the full series key already compared in this slice. Count a
    // repeated instant once, and include warm-cache hits in the overlap.
    for (const [k, { key, drafts }] of slice) {
      const first = newestOf.get(k)?.record ?? drafts[0];
      if (
        !first ||
        first["forecast"] ||
        (first["subject"] as Rec | undefined)?.["kind"] !== "feature" ||
        (first["provenance"] as Rec | undefined)?.["origin"] !== "feed" ||
        (first["provenance"] as Rec)["accessMode"] !== "bulk"
      )
        continue;
      const prior = latest.get(k);
      const held = cached.has(k) || (prior && (prior.expires_at?.getTime() ?? Infinity) > now);
      if (!held && !writtenIds.has(k) && !(prior && expiryMoved.has(prior.series_id))) continue;
      const product = productOf(
        key.property,
        (first["subject"] as Rec)["componentKey"] !== undefined,
      );
      const tally = populationFor(counts.turnover.products, product);
      // A series that had expired has its row still. Its return adds none.
      const known = cached.has(k) || prior !== undefined;
      if (!known) tally.before--;
      if (
        (expiryOf(first) ?? Infinity) <= now ||
        (typeof first["validUntil"] === "string" && Date.parse(first["validUntil"]) <= now)
      )
        continue;
      if (revised.has(k)) tally.revisions++;
      const field = known ? "overlap" : "births";
      tally[field]++;
      counts.turnover[field]++;
    }
  }
  await pinDescriptors(
    tx,
    history.map(({ key, row, record }) => ({
      row,
      record,
      seriesId: Number(ids.get(key)),
      latest: latest.get(key),
      hash: newestHistoryOf.get(key) === row ? newestOf.get(key)?.templateHash : undefined,
    })),
    counts.turnover,
  );
  // One statement may not touch a row twice: a reading repeated in one poll
  // keeps its last copy, however its source spelled the instants.
  const rows = new Map(
    history.map(({ key, row }) => [
      jcs([key, instantKey(row["phenomenon_start"]), instantKey(row["issued_at"])]),
      { ...row, series_id: ids.get(key) },
    ]),
  );
  const stored = await insertRows(
    tx,
    "observation",
    HISTORY_COLUMNS,
    [...rows.values()],
    `${upsertClause(HISTORY_KEY, HISTORY_COLUMNS)} WHERE ${HISTORY_CHANGED}`,
    "series_id, phenomenon_start, issued_at",
  );
  counts.history += stored.length;
  // The reading of a latest row and its history row are one reading.
  const inLatest = new Set<string>();
  for (const [k, id] of writtenIds) {
    const row = newestHistoryOf.get(k);
    if (row !== undefined) inLatest.add(historyRowKey(id, row));
  }
  counts.kept +=
    written.length +
    stored.filter((row) => !inLatest.has(historyRowKey(Number(row["series_id"]), row))).length;
  lap("readings/history");
  if (cache === undefined) return;
  for (const k of cached) cache.seen(k);
  // A polled series' reading mostly holds, so its entry is kept from its
  // first write; any other series' from a poll that found it unchanged.
  for (const [k, { drafts: series }] of looked) {
    const first = series[0];
    if (first === undefined) continue;
    const polled = validWhilePolled(ctx.registry, first);
    const writtenRow = newestOf.get(k);
    const held = latest.get(k);
    const id = writtenIds.get(k);
    if (writtenRow !== undefined && id !== undefined) {
      const newest = writtenRow.record;
      if (polled || cache.get(k) !== undefined) {
        cache.set(k, {
          seriesId: id,
          contentHash: newest["contentHash"] as string,
          templateHash: writtenRow.templateHash,
          restates: write.restates(
            newest["result"],
            creditProvenance(newest),
            newest["baseline"] ?? null,
          ),
          effectiveFrom: startOf(newest),
          expiresAt: expiryOf(newest),
          ended: newest["validUntil"] !== undefined,
        });
      }
    } else if (writtenRow === undefined && held !== undefined) {
      const movedTo = expiryMoved.get(held.series_id);
      cache.set(k, {
        seriesId: Number(held.series_id),
        contentHash: held.content_hash,
        templateHash: held.template_hash,
        restates: write.restates(held.result, held.credit_provenance, held.baseline ?? null),
        effectiveFrom: held.effective_from.getTime(),
        expiresAt:
          movedTo === undefined
            ? (held.expires_at?.getTime() ?? null)
            : movedTo === null
              ? null
              : Date.parse(movedTo),
        ended: held.ended,
      });
    } else if (cache.get(k) !== undefined) {
      cache.delete(k);
    }
  }
}
