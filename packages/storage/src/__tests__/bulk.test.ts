import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WRITE_BATCH_SIZE, writeBatches, writeBatchSizeFromEnv } from "../bulk.js";

const sizeOf = (raw: string) => writeBatchSizeFromEnv({ OPENCONDITIONS_DB_WRITE_BATCH_SIZE: raw });

describe("writeBatchSizeFromEnv", () => {
  it("keeps a thousand rows per statement when unset or empty", () => {
    expect(DEFAULT_WRITE_BATCH_SIZE).toBe(1000);
    expect(writeBatchSizeFromEnv({})).toBe(1000);
    expect(sizeOf("")).toBe(1000);
    expect(sizeOf("  ")).toBe(1000);
  });

  it("takes a whole number up to the default", () => {
    expect(sizeOf("1")).toBe(1);
    expect(sizeOf(" 250 ")).toBe(250);
    expect(sizeOf("1000")).toBe(1000);
  });

  it.each(["0", "-3", "1.5", "1e3", "0x10", "lots", "250 rows", "1001", "9007199254740993"])(
    "refuses %s, naming the variable",
    (raw) => {
      expect(() => sizeOf(raw)).toThrow(`OPENCONDITIONS_DB_WRITE_BATCH_SIZE: "${raw}"`);
    },
  );
});

describe("writeBatches", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("yields every row once, in order, in batches of the configured size", () => {
    vi.stubEnv("OPENCONDITIONS_DB_WRITE_BATCH_SIZE", "2");
    expect([...writeBatches([1, 2, 3, 4, 5])]).toEqual([[1, 2], [3, 4], [5]]);
    expect([...writeBatches([1, 2])]).toEqual([[1, 2]]);
    expect([...writeBatches([])]).toEqual([]);
  });
});
