import { historyRowOf, seriesKeyOf } from "@openconditions/core";
import { historyEligible } from "@openconditions/model";
import { insertRows } from "./bulk.js";
import { pinDescriptors } from "./observation-descriptors.js";
import { partitionCoverage, retentionDaysOf } from "./observation-partitions.js";
import {
  captureContributorReceipts,
  type ReceiptAcquisition,
  type ReceiptCache,
} from "./observation-receipts.js";
import {
  effectiveFrom,
  HISTORY_COLUMNS,
  HISTORY_KEY,
  keyString,
  type ObservationCounts,
  type ObservationWriteContext,
  type Rec,
  SERIES_COLUMNS,
  SERIES_KEY,
  type Seal,
  seriesRowKey,
  seriesRowOf,
  startOf,
  type Transient,
} from "./observation-rows.js";
import { pause, RECORDS_PER_TURN } from "./pause.js";
import type { SourcePublication } from "./publication.js";
import { upsertSeries } from "./published-rows.js";
import type { Rejection } from "./write-records.js";

/**
 * Appends readings of transient properties: each series holds one reading
 * of one instant (a satellite detection at a place), so nothing stored is
 * read to compare with. A series is created with its reading and its
 * history row; a reading its series already holds, or an older one, writes
 * nothing; a later reading of the same series (a detection at the very same
 * place) moves its row like any newer reading. A poll restating a day of
 * detections thus costs one insert per reading and no read of its source's
 * series.
 */
export async function writeTransient(
  publication: SourcePublication,
  sourceId: string,
  readings: readonly Transient[],
  ctx: ObservationWriteContext,
  counts: ObservationCounts,
  rejected: Rejection[],
  seal: Seal,
  receipts: ReceiptCache,
): Promise<void> {
  if (readings.length === 0) return;
  const { tx } = publication;
  const now = Date.parse(ctx.now);
  const covers = partitionCoverage(ctx.registry, now);
  const seriesRows: Rec[] = [];
  const acquisitions: ReceiptAcquisition[] = [];
  const history = new Map<string, { row: Rec; record: Rec }>();
  let handled = 0;
  for (const { draft, property } of readings) {
    if (++handled % RECORDS_PER_TURN === 0) await pause();
    const sealed = seal(draft);
    if (!sealed.ok) {
      rejected.push({ class: "observation", id: draft["id"] as string, issues: sealed.issues });
      continue;
    }
    const record = sealed.value as unknown as Rec;
    const retentionDays = ctx.keepsHistory === false ? undefined : retentionDaysOf(property);
    const row = seriesRowOf(
      { ...record, sinceAt: effectiveFrom(record) },
      property,
      retentionDays,
      ctx.now,
    );
    seriesRows.push(row);
    acquisitions.push({ row, provenance: record["provenance"] as Rec });
    if (
      retentionDays === undefined ||
      !historyEligible(record as unknown as Parameters<typeof historyEligible>[0])
    ) {
      continue;
    }
    if (!covers(retentionDays, startOf(record))) {
      counts.outsideRetention++;
      continue;
    }
    const historyRow = {
      retention_days: retentionDays,
      ...historyRowOf(record, property.result, retentionDays > 0 ? ctx : {}),
    };
    history.set(keyString(seriesKeyOf(record)), { row: historyRow, record });
    acquisitions.push({ row: historyRow, provenance: record["provenance"] as Rec, history: true });
  }
  await captureContributorReceipts(tx, acquisitions, ctx.now, receipts);
  type Written = { series_id: number } & Record<
    "subject_key" | "property" | "qualifier_key" | "source_id",
    string
  >;
  const { rows: written } = await upsertSeries<Written>(
    publication,
    sourceId,
    SERIES_KEY,
    SERIES_COLUMNS,
    seriesRows,
    {
      where: "observation_latest.effective_from < excluded.effective_from",
      returning: "series_id, subject_key, property, qualifier_key, source_id",
    },
  );
  counts.latest += written.length;
  counts.kept += written.length;
  counts.unchanged += seriesRows.length - written.length;
  // Only a reading that wrote its series is new: one its series already
  // held has its history row.
  const samples = written.flatMap((w) => {
    const sample = history.get(seriesRowKey(w, w.source_id));
    return sample === undefined ? [] : [{ ...sample, seriesId: Number(w.series_id) }];
  });
  await pinDescriptors(tx, samples, counts.turnover);
  const rows = samples.map(({ row, seriesId }) => ({ ...row, series_id: seriesId }));
  const stored = await insertRows(
    tx,
    "observation",
    HISTORY_COLUMNS,
    rows,
    `ON CONFLICT (${HISTORY_KEY.join(", ")}) DO NOTHING`,
    "series_id",
  );
  counts.history += stored.length;
}
