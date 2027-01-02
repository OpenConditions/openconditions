import { templateHash, templateOf } from "@openconditions/core";
import { type Sql, serializeBatch, writeBatches } from "./bulk.js";
import type { Latest, Rec, SeriesTurnover } from "./observation-rows.js";

export interface Sample {
  row: Rec;
  record: Rec;
  seriesId: number;
  latest?: Latest;
  hash?: string;
}

/**
 * The usual poll already knows the id from the latest lookup. Only new,
 * changed and backfilled descriptions take a round trip, in bounded batches.
 * Source serialization excludes a competing insert of the same version.
 */
export async function pinDescriptors(
  tx: Sql,
  samples: Sample[],
  turnover?: SeriesTurnover,
): Promise<void> {
  for (const batch of writeBatches(samples)) await pinBatch(tx, batch, turnover);
}

async function pinBatch(tx: Sql, samples: Sample[], turnover?: SeriesTurnover): Promise<void> {
  const versions = new Map<
    string,
    { series_id: number; template_hash: string; receipt_id: string; template: Rec; rows: Rec[] }
  >();
  for (const { row, record, seriesId, latest, hash } of samples) {
    const provenance = (row["extra"] as Rec)["provenance"] as Rec;
    const receipt = provenance["creditReceiptId"] as string;
    if (
      latest?.descriptor_id &&
      Number(latest.series_id) === seriesId &&
      latest.template_hash === hash &&
      latest.contributor_receipt_id === receipt
    ) {
      row["descriptor_id"] = latest.descriptor_id;
      continue;
    }
    const template = templateOf(record);
    const digest = hash ?? templateHash(template);
    const key = `${seriesId}/${digest}/${receipt}`;
    const version = versions.get(key);
    if (version) version.rows.push(row);
    else {
      // The immutable receipt already supplies the full captured credit.
      const {
        attribution: _credit,
        upstream: _upstream,
        mergedSources: _merged,
        ...shared
      } = template["provenance"] as Rec;
      versions.set(key, {
        series_id: seriesId,
        template_hash: digest,
        receipt_id: receipt,
        template: { ...template, provenance: shared },
        rows: [row],
      });
    }
  }
  if (versions.size === 0) return;
  const batch = [...versions.values()];
  const ids = await tx.unsafe<{ i: number; id: string; bytes: number }[]>(
    `WITH incoming AS (
         SELECT * FROM jsonb_to_recordset($1::text::jsonb)
           AS r(i int, series_id bigint, template_hash text, receipt_id text, template jsonb)
       ), held AS (
         SELECT i, d.id FROM incoming JOIN conditions.observation_descriptor d
           USING (series_id, template_hash, receipt_id)
       ), added AS (
         INSERT INTO conditions.observation_descriptor (series_id, template_hash, receipt_id, template)
         SELECT series_id, template_hash, receipt_id, template FROM incoming
          WHERE i NOT IN (SELECT i FROM held)
         RETURNING id, series_id, template_hash, receipt_id, ${turnover ? "pg_column_size(observation_descriptor)" : "0"} AS bytes
       )
       SELECT i, id::text,0 AS bytes FROM held UNION ALL
       SELECT i, id::text,bytes FROM incoming JOIN added USING (series_id, template_hash, receipt_id)`,
    [
      await serializeBatch(
        tx,
        batch.map(({ rows: _rows, ...version }, i) => ({ i, ...version })),
      ),
    ],
  );
  if (ids.length !== batch.length) throw new Error("Missing observation descriptor");
  for (const { i, id, bytes } of ids) {
    if (turnover && bytes > 0) {
      turnover.descriptors++;
      turnover.bytes += bytes;
    }
    const version = batch[i];
    if (!version) throw new Error("Invalid observation descriptor index");
    for (const row of version.rows) row["descriptor_id"] = id;
  }
}
