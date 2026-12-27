import { expect, test } from "vitest";
import { resolveIngestPoolLimits } from "../db-pools.js";
import { bindOptionsFromEnv } from "../pipeline/bind-records.js";

test("a fractional concurrency below one cannot leave binding enabled without any workers", () => {
  expect(bindOptionsFromEnv({ BIND_CONCURRENCY: "0.5" })).toMatchObject({
    enabled: true,
    concurrency: 8,
  });
  expect(bindOptionsFromEnv({ BIND_CONCURRENCY: "2.5" }).concurrency).toBe(2);
});
test.each(["WRITER", "API", "MAINTENANCE"])(
  "an oversized %s pool names the setting before constructing a client",
  (role) => {
    const key = `OPENCONDITIONS_DB_${role}_MAX`;
    expect(() => resolveIngestPoolLimits({ [key]: "4294967296" })).toThrow(key);
  },
);
