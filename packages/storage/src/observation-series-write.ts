import { historyRowOf, templateHash, templateOf, validWhilePolled } from "@openconditions/core";
import { historyEligible, jcs, type ValidationResult } from "@openconditions/model";
import { insertRows, type Sql, updateRows, upsertClause } from "./bulk.js";
import type { LatestCacheWrite } from "./latest-cache.js";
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
import { pause, RECORDS_PER_TURN } from "./pause.js";
import { expiryOf } from "./record-rows.js";
import type { Rejection } from "./write-records.js";

/**
 * Series a write compares and writes at a time. A poll of a large sensor
 * network holds hundreds of thousands of readings; sealed, compared with
 * their series and turned into rows all at once, they outgrow the heap.
 */
export const SERIES_PER_SLICE = 1000;

/** What one write of a source's series uses throughout. */
export interface SeriesWrite {
  tx: Sql;
  ctx: ObservationWriteContext;
  rejected: Rejection[];
  seal: Seal;
  /** The write's `contentHash`, hashing what its drafts share once. */
  hash: (draft: Rec) => string;
  /** What earlier polls left in the series' rows, when the write keeps such a cache. */
  cache: LatestCacheWrite | undefined;
  restates: RestatesDigest;
  frontiers: Map<string, number>;
  counts: ObservationCounts;
  /** Ends the stage under way (`readings/<stage>`). */
  lap: (stage: string) => void;
  receipts: ReceiptCache;
}

/** Writes the readings of a slice of a write's series, keyed as `keyString` keys them. */
export async function writeSeries(
  write: SeriesWrite,
  slice: readonly (readonly [string, PendingSeries])[],
): Promise<void> {
  const { tx, ctx, rejected, seal, hash: hashOf, cache, frontiers, counts, lap, receipts } = write;
  const now = Date.parse(ctx.now);
  const covers = partitionCoverage(now);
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
  const legacyAcquisitions: ReceiptAcquisition[] = [];
  const expiryMoved = new Map<number, unknown>();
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
      if ((!polled && identical) || restated || superseded) {
        counts.unchanged++;
        if (
          ctx.captureEvidence === "acquired" &&
          held !== undefined &&
          held.contributor_receipt_id === null &&
          !superseded
        ) {
          legacyAcquisitions.push({
            row: { series_id: held.series_id, content_hash: held.content_hash },
            provenance: draft["provenance"] as Rec,
          });
        }
        // A reading fetched again keeps its row; only the expiry its source now states moves.
        if (
          held !== undefined &&
          !superseded &&
          (held.content_hash === hash || inEffect === held.result) &&
          expiryOf(draft) !== (held.expires_at?.getTime() ?? null)
        ) {
          expiryMoved.set(
            held.series_id,
            (draft["freshness"] as Rec | undefined)?.["expiresAt"] ?? null,
          );
        }
        continue;
      }
      const sealed = prepared.get(draft) ?? seal(draft, hash);
      if (!sealed.ok) {
        rejected.push({ class: "observation", id: draft["id"] as string, issues: sealed.issues });
        continue;
      }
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
  }
  lap("readings/compare");

  await captureContributorReceipts(tx, legacyAcquisitions, ctx.now, receipts);
  if (legacyAcquisitions.length > 0)
    await tx.unsafe(
      `UPDATE conditions.observation_latest l SET contributor_receipt_id=r.contributor_receipt_id
       FROM jsonb_to_recordset($1::text::jsonb) AS r(series_id bigint,content_hash text,contributor_receipt_id text)
       WHERE l.series_id=r.series_id AND l.contributor_receipt_id IS NULL AND l.reading->>'contentHash'=r.content_hash`,
      [JSON.stringify(legacyAcquisitions.map((a) => a.row))],
    );

  if (expiryMoved.size > 0) {
    await tx.unsafe(
      `UPDATE conditions.observation_latest l
          SET expires_at = n.expires_at::timestamptz,
              reading = CASE WHEN n.expires_at IS NULL
                THEN l.reading #- '{freshness,expiresAt}'
                ELSE jsonb_set(l.reading, '{freshness,expiresAt}', to_jsonb(n.expires_at)) END
         FROM jsonb_to_recordset($1::text::jsonb) AS n(series_id bigint, expires_at text)
        WHERE l.series_id = n.series_id`,
      [
        JSON.stringify(
          [...expiryMoved].map(([series_id, expires_at]) => ({ series_id, expires_at })),
        ),
      ],
    );
  }
  lap("readings/restated");

  const acquisitions: ReceiptAcquisition[] = [];
  const seriesRows: Rec[] = [];
  const readingRows: Rec[] = [];
  // The whole row of a series written by its reading alone, should its row have gone.
  const wholeRowOf = new Map<number, () => Rec>();
  const history: { key: string; row: Rec }[] = [];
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
      component && property.retention?.componentHistory === false
        ? undefined
        : retentionDaysOf(property);
    const rollupPeriod = property.retention?.rollup?.period;
    const frontier = rollupPeriod === undefined ? undefined : frontiers.get(rollupPeriod);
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
        if (covers(retentionDays, startOf(record))) {
          if (frontier !== undefined && startOf(record) < frontier) counts.pastRollup++;
          const row = {
            retention_days: retentionDays,
            // Poll attempts outlive finite history only; a keep-everything row
            // keeps its payload hash itself.
            ...historyRowOf(record, property.result, retentionDays > 0 ? ctx : {}),
          };
          history.push({ key: k, row });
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
  type Written = { series_id: number } & Record<
    "subject_key" | "property" | "qualifier_key" | "source_id",
    string
  >;
  const upsert = (rows: readonly Rec[]) =>
    insertRows<Written>(
      tx,
      "observation_latest",
      SERIES_COLUMNS,
      rows,
      // A moved speed site keeps its series ID and history. Fence the
      // previous location out of new road profiles without deleting history.
      // Reading-only updates never write the template or this boundary.
      `${upsertClause(SERIES_KEY, SERIES_COLUMNS)},
        location_changed_at = CASE WHEN excluded.property='traffic.speed'
          AND (observation_latest.template->'location') IS DISTINCT FROM (excluded.template->'location')
          THEN GREATEST(observation_latest.location_changed_at,excluded.effective_from)
          ELSE observation_latest.location_changed_at END`,
      returning,
    );
  // A series whose template did not change: only its reading moves.
  const moved = await updateRows<Written>(
    tx,
    "observation_latest",
    { name: "series_id", type: "bigint" },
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
  for (const w of written) {
    const k = seriesRowKey(w, w.source_id);
    ids.set(k, Number(w.series_id));
    writtenIds.set(k, Number(w.series_id));
  }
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
          ...(polled
            ? {
                templateHash: writtenRow.templateHash,
                restates: write.restates(
                  newest["result"],
                  creditProvenance(newest),
                  newest["baseline"] ?? null,
                ),
              }
            : {}),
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
        ...(polled
          ? {
              templateHash: held.template_hash,
              restates: write.restates(held.result, held.credit_provenance, held.baseline ?? null),
            }
          : {}),
        effectiveFrom: held.effective_from.getTime(),
        expiresAt:
          movedTo === undefined
            ? (held.expires_at?.getTime() ?? null)
            : movedTo === null
              ? null
              : Date.parse(movedTo as string),
        ended: held.ended,
      });
    } else if (cache.get(k) !== undefined) {
      cache.delete(k);
    }
  }
}
