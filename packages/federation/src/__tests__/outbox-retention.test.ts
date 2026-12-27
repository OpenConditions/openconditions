import type postgres from "postgres";
import { expect, it } from "vitest";
import { pruneOutbox } from "../outbox-retention.js";

it("terminates with a positive batch limit even when the override is less than one", async () => {
  const limits: number[] = [];
  const sql = (_parts: TemplateStringsArray, _cutoff: string, limit: number) => {
    if (limits.length > 1) throw new Error("pruning continued after an empty batch");
    limits.push(limit);
    return { count: limits.length === 1 ? Math.min(1, limit) : 0 };
  };
  const result = await pruneOutbox(sql as unknown as postgres.Sql, {
    now: "2026-07-15T00:00:00.000Z",
    batchSize: 0.5,
  });
  expect(result.deleted).toBe(1);
  expect(limits).toEqual([1, 1]);
});
