import type { QueryRunner } from "@openconditions/core";
import type postgres from "postgres";

export function runner(sql: postgres.Sql | postgres.TransactionSql): QueryRunner {
  return {
    async execute<T = unknown>(query: string, params?: unknown[]): Promise<T> {
      const rows = params ? await sql.unsafe(query, params as never[]) : await sql.unsafe(query);
      return rows as T;
    },
  };
}
