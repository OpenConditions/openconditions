import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_WRITE_BATCH_SIZE,
  guardWriteBatches,
  insertRows,
  updateRows,
  writeBatches,
  writeBatchSizeFromEnv,
} from "../bulk.js";
import { applyObservationRevisions } from "../observation-revisions.js";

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

it("checks each serialized batch before the database sees it and isolates transactions", async () => {
  const statements: string[] = [];
  const tx = () =>
    ({
      unsafe: async (_query: string, [data]: [string]) => {
        statements.push(data);
        return Object.assign([], { count: 1 });
      },
    }) as never;
  const first = tx(),
    second = tx();
  const allowance = Buffer.byteLength(JSON.stringify([{ id: "a" }]));
  guardWriteBatches(first, async (bytes) => {
    if (bytes > allowance) throw new Error("no room");
  });
  vi.stubEnv("OPENCONDITIONS_DB_WRITE_BATCH_SIZE", "1");
  try {
    await expect(
      insertRows(first, "reporter", [{ name: "id", type: "text" }], [{ id: "a" }, { id: "ö" }]),
    ).rejects.toThrow("no room");
    await updateRows(
      second,
      "reporter",
      { name: "id", type: "text" },
      [{ name: "name", type: "text" }],
      [{ id: "b", name: "ö" }],
    );
    await expect(
      updateRows(
        first,
        "reporter",
        { name: "id", type: "text" },
        [{ name: "name", type: "text" }],
        [{ id: "b", name: "ö" }],
      ),
    ).rejects.toThrow("no room");
    expect(statements.map((s) => JSON.parse(s))).toEqual([[{ id: "a" }], [{ id: "b", name: "ö" }]]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("checks a singleton revision even when it bypasses a bulk insert", async () => {
  const statements: string[] = [];
  const tx = (async (query: TemplateStringsArray) => {
    statements.push(query.join(" "));
    return [];
  }) as never;
  guardWriteBatches(tx, async () => {
    throw new Error("revoked");
  });
  const revision = {
    featureId: "id",
    property: "speed",
    measuredAt: "2026-01-01T00:00:00Z",
    rank: "1",
    signature: "x",
    suppressed: false,
  };
  await expect(
    applyObservationRevisions({ tx } as never, "test", [], {
      observationRevisions: [revision],
    } as never),
  ).rejects.toThrow("revoked");
  expect(statements.some((stmt) => stmt.includes("INSERT INTO"))).toBe(false);
});
