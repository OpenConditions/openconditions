import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AnswerTooLarge, ReadAllowance, runner, SIZED_JSON } from "../query-runner.js";

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 1, types: { json: SIZED_JSON } } });
});
afterAll(() => db?.close());

const MB = 1024 * 1024;
/** `n` records of about a megabyte each. */
const LARGE = `SELECT i AS id, jsonb_build_object('text', repeat('x', ${MB})) AS record
                 FROM generate_series(1, $1::int) i`;

describe("a read of the API", () => {
  it("returns its rows as the driver does while they fit", async () => {
    const read = runner(db.sql, () => new ReadAllowance(3 * MB));
    const rows = await read.execute<{ id: number; record: { text: string } }[]>(LARGE, [2]);
    expect(rows.map(({ id, record }) => [id, record.text.length])).toEqual([
      [1, MB],
      [2, MB],
    ]);
    // Each query has an allowance of its own.
    expect(await read.execute(LARGE, [2])).toHaveLength(2);
  });

  it("ends while the rows still come in once they are too much, and leaves its connection fit", async () => {
    const parse = vi.spyOn(JSON, "parse");
    const read = runner(db.sql, () => new ReadAllowance(3 * MB));
    const error = await read.execute(LARGE, [200]).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(AnswerTooLarge);
    expect(error).toMatchObject({ statusCode: 413 });
    expect(parse.mock.calls.length).toBeLessThan(150);
    parse.mockRestore();
    expect(await read.execute("SELECT 1 AS one")).toEqual([{ one: 1 }]);
  });

  it("counts several queries together where they make one answer", async () => {
    const allowance = new ReadAllowance(3 * MB);
    const read = runner(db.sql, () => allowance);
    await read.execute(LARGE, [2]);
    await expect(read.execute(LARGE, [2])).rejects.toThrow(AnswerTooLarge);
  });

  it("counts text, arrays and documents a plain connection read", () => {
    expect(new ReadAllowance(10).take({ a: "x".repeat(11) })).toBe(false);
    expect(new ReadAllowance(10).take({ a: ["x".repeat(6), "x".repeat(6)] })).toBe(false);
    expect(new ReadAllowance(10).take({ a: { b: "x".repeat(6) } })).toBe(false);
    expect(new ReadAllowance(100).take({ a: 1, b: null, c: new Date(), d: "x" })).toBe(true);
  });
});
