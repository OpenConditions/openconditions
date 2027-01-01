import { describe, expect, it } from "vitest";
import { findSqlOrderFindings, textOrderedNames } from "../check-sql-order.js";

const names = (sql: string) => textOrderedNames(sql).map((f) => f.name);

describe("a query that orders by a name it gave to a text", () => {
  it.each([
    ["SELECT version::text AS version FROM t ORDER BY version, ordinal LIMIT 5", ["version"]],
    ["SELECT t.seq::text AS seq FROM t ORDER BY t.txid, seq DESC", ["seq"]],
    ["SELECT id::text AS id FROM t ORDER BY id", ["id"]],
    ["SELECT seq::text AS seq FROM t ORDER BY seq FOR UPDATE", ["seq"]],
    ["(SELECT seq::text AS seq FROM t ORDER BY seq)", ["seq"]],
  ])("is found in %s", (sql, found) => {
    expect(names(sql)).toEqual(found);
  });

  it.each([
    "SELECT version::text AS version FROM t o ORDER BY o.version, o.ordinal",
    "SELECT version::text AS version, name FROM t ORDER BY name LIMIT 5",
    "SELECT version::float8 AS version FROM t ORDER BY version",
    "SELECT seq::text AS at FROM t ORDER BY seq",
  ])("is not seen in %s", (sql) => {
    expect(names(sql)).toEqual([]);
  });

  it("is told by file and line, one statement at a time", () => {
    const source = [
      "const a = sql`SELECT version::text AS version FROM a`;",
      "const b = sql`SELECT version FROM b ORDER BY version`;",
      "const c = sql`SELECT version::text AS version",
      "  FROM c ORDER BY version`;",
    ].join("\n");
    expect(findSqlOrderFindings("x.ts", source)).toEqual([
      { file: "x.ts", line: 4, name: "version" },
    ]);
  });
});
