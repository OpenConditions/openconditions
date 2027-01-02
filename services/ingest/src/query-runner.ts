import type { QueryRunner } from "@openconditions/core";
import type postgres from "postgres";

/** What a read brought is more than one answer may hold; the client has to ask for less. */
export class AnswerTooLarge extends Error {
  readonly statusCode = 413;
  constructor() {
    super(
      "the answer would be too large: ask for a smaller limit, a smaller bbox or fewer sources",
    );
  }
}

/** The size of each JSON document as it came from the database. */
const documentBytes = new WeakMap<object, number>();

/** How the API's connections read `json` and `jsonb`: as the driver does, noting what each took. */
export const SIZED_JSON: postgres.PostgresType = {
  to: 114,
  from: [114, 3802],
  serialize: (value: unknown) => JSON.stringify(value),
  parse: (text: string) => {
    const value: unknown = JSON.parse(text);
    if (value !== null && typeof value === "object") documentBytes.set(value, text.length);
    return value;
  },
};

/** About what one value of a row takes. */
function bytesOf(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (value === null || typeof value !== "object" || value instanceof Date) return 8;
  if (Buffer.isBuffer(value)) return value.length;
  const noted = documentBytes.get(value);
  if (noted !== undefined) return noted;
  // An array of the database's, or a document a connection without SIZED_JSON read.
  return Array.isArray(value)
    ? value.reduce<number>((sum, item) => sum + bytesOf(item), 8)
    : JSON.stringify(value).length;
}

/** What the reads of one answer may still bring. */
export class ReadAllowance {
  constructor(private left: number) {}

  /** Whether another row fits. */
  take(row: object): boolean {
    for (const value of Object.values(row)) this.left -= bytesOf(value);
    return this.left >= 0;
  }
}

/**
 * Runs the readers' queries on `sql`. With `allowance`, a query whose rows come
 * to more is cancelled while they arrive and throws {@link AnswerTooLarge}: how many
 * rows a page has says nothing of their size, which their publishers decide.
 */
export function runner(
  sql: postgres.Sql | postgres.TransactionSql,
  allowance?: () => ReadAllowance,
): QueryRunner {
  return {
    async execute<T = unknown>(query: string, params: unknown[] = []): Promise<T> {
      const running = sql.unsafe(query, params as never[]);
      if (allowance === undefined) return (await running) as T;
      const left = allowance();
      const rows: object[] = [];
      let over = false;
      try {
        await running.forEach((row) => {
          if (over) return;
          over = !left.take(row);
          if (!over) {
            rows.push(row);
            return;
          }
          rows.length = 0;
          void running.cancel();
        });
      } catch (err) {
        if (!over) throw err;
      }
      if (over) throw new AnswerTooLarge();
      return rows as T;
    },
  };
}
