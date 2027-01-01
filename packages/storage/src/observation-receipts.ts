import { CONTRIBUTOR_RECEIPT_VERSION } from "@openconditions/core";
import { jcs, sha256Hex } from "@openconditions/model";
import { insertRows, type Sql } from "./bulk.js";
import type { Rec, SeriesTurnover } from "./observation-rows.js";

export interface ReceiptAcquisition {
  row: Rec;
  provenance: Rec;
  history?: boolean;
}

/**
 * The contributor receipts one write has captured, by their descriptor's
 * canonical key, and each descriptor's key by its plain JSON. A poll's
 * readings share a few attributions: each is serialized canonically and
 * captured once per write, not once per reading or per slice.
 */
export interface ReceiptCache {
  keys: Map<string, string>;
  ids: Map<string, string>;
  turnover?: SeriesTurnover;
}

export const receiptCache = (turnover?: SeriesTurnover): ReceiptCache => ({
  turnover,
  keys: new Map(),
  ids: new Map(),
});

/** Capture once per distinct actual provenance in a write, outside canonical record bodies. */
export async function captureContributorReceipts(
  tx: Sql,
  acquisitions: ReceiptAcquisition[],
  now: string,
  cache: ReceiptCache,
): Promise<void> {
  if (acquisitions.length === 0) return;
  const inputs = new Map<
    string,
    { source_id: unknown; attribution: unknown; upstream: unknown; mergedSources?: unknown }
  >();
  // The newest sample also writes the latest row. Its two owners share a
  // sealed provenance object; serialize/hash that object only once.
  const provenanceKeys = new WeakMap<Rec, string>();
  const keys = acquisitions.map(({ provenance }) => {
    const existing = provenanceKeys.get(provenance);
    if (existing !== undefined) return existing;
    const descriptor = {
      source_id: provenance["sourceId"],
      attribution: provenance["attribution"] ?? {},
      upstream: provenance["upstream"] ?? [],
      ...(provenance["mergedSources"] !== undefined
        ? { mergedSources: provenance["mergedSources"] }
        : {}),
    };
    const plain = JSON.stringify(descriptor);
    let key = cache.keys.get(plain);
    if (key === undefined) {
      key = jcs(descriptor);
      cache.keys.set(plain, key);
    }
    if (!cache.ids.has(key)) inputs.set(key, descriptor);
    provenanceKeys.set(provenance, key);
    return key;
  });
  const assign = () => {
    for (const [i, acquisition] of acquisitions.entries()) {
      const key = keys[i];
      const id = key === undefined ? undefined : cache.ids.get(key);
      if (id === undefined) throw new Error("Missing captured contributor receipt id");
      const { row, history } = acquisition;
      if (!history) {
        row["contributor_receipt_id"] = id;
        continue;
      }
      const extra = (row["extra"] as Rec | null) ?? {};
      const {
        attribution: _attribution,
        upstream: _upstream,
        mergedSources: _merged,
        ...varying
      } = (extra["provenance"] as Rec | undefined) ?? {};
      row["extra"] = { ...extra, provenance: { ...varying, creditReceiptId: id } };
    }
  };
  if (inputs.size === 0) {
    assign();
    return;
  }
  const captured = await tx.unsafe<{ key: string; contributors: unknown }[]>(
    `SELECT r.key, conditions.flow_credit(r.source_id, r.attribution, r.upstream) AS contributors
       FROM jsonb_to_recordset($1::text::jsonb) AS r(key text, source_id text, attribution jsonb, upstream jsonb)`,
    [JSON.stringify([...inputs].map(([key, input]) => ({ key, ...input })))],
  );
  const receipts = captured.map(({ key, contributors }) => {
    const input = inputs.get(key);
    if (input === undefined) {
      throw new Error("Captured contributor receipt lacks input descriptor");
    }
    const provenance = {
      sourceId: input.source_id,
      attribution: input.attribution,
      upstream: input.upstream,
      ...(input.mergedSources !== undefined ? { mergedSources: input.mergedSources } : {}),
    };
    const id = sha256Hex(jcs({ version: CONTRIBUTOR_RECEIPT_VERSION, contributors, provenance }));
    cache.ids.set(key, id);
    return { id, version: CONTRIBUTOR_RECEIPT_VERSION, contributors, provenance, created_at: now };
  });
  const added = await insertRows<{ bytes: number }>(
    tx,
    "contributor_receipt",
    [
      { name: "id", type: "text" },
      { name: "version", type: "smallint" },
      { name: "contributors", type: "jsonb" },
      { name: "provenance", type: "jsonb" },
      { name: "created_at", type: "timestamptz" },
    ],
    [...new Map(receipts.map((r) => [r.id, r])).values()],
    "ON CONFLICT (id) DO NOTHING",
    cache.turnover ? "pg_column_size(contributor_receipt) AS bytes" : "",
  );
  if (cache.turnover) {
    cache.turnover.receipts += added.length;
    for (const row of added) cache.turnover.bytes += row.bytes;
  }
  assign();
}
