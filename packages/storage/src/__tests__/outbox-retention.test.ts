import type postgres from "postgres";
import { expect, it } from "vitest";
import { pruneOutbox } from "../outbox-retention.js";

it("terminates with a positive batch limit even when the override is less than one", async () => {
  const limits: unknown[] = [];
  const query = (parts: TemplateStringsArray, ...values: unknown[]) => {
    if (parts[0]?.includes("SELECT DISTINCT source_id")) return [{ source_id: "events" }];
    if (!parts[0]?.includes("DELETE FROM conditions.federation_outbox")) return [];
    if (limits.length > 1) throw new Error("pruning continued after an empty batch");
    const limit = parts.findIndex((part) => /\bLIMIT\s*$/i.test(part));
    limits.push(values[limit]);
    return [{ count: limits.length === 1 ? 1 : 0 }];
  };
  const sql = Object.assign(query, {
    begin: async (work: (tx: typeof query) => Promise<unknown>) => work(query),
  });
  const result = await pruneOutbox(sql as unknown as postgres.Sql, {
    now: "2026-07-15T00:00:00.000Z",
    batchSize: 0.5,
  });
  expect(result.deleted).toBe(1);
  expect(limits).toEqual([1, 1]);
});
