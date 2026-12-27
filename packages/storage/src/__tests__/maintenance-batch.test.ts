import { productionRegistry } from "@openconditions/model-registry";
import type postgres from "postgres";
import { expect, it } from "vitest";
import { reconcileFederation, seedFederation } from "../federation-reconcile.js";
import { refreshOutdatedFusions } from "../fused-rows.js";

const registry = productionRegistry();
const unexpectedQuery = (() => {
  throw new Error("storage accessed with invalid batch size");
}) as unknown as postgres.Sql;

it.each([0, -1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
  "rejects batchSize %s before starting maintenance",
  async (batchSize) => {
    await expect(reconcileFederation(unexpectedQuery, { batchSize })).rejects.toThrow(RangeError);
    await expect(seedFederation(unexpectedQuery, { batchSize })).rejects.toThrow(RangeError);
    await expect(
      refreshOutdatedFusions(unexpectedQuery, {
        batchSize,
        registry,
        instanceId: "test.local",
        now: () => new Date().toISOString(),
      }),
    ).rejects.toThrow(RangeError);
  },
);
