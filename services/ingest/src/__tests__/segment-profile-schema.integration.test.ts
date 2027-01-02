import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { useTestSql } from "./helpers/integration-sql.js";

let sql: postgres.Sql;

useTestSql(
  (client) => {
    sql = client;
  },
  { max: 3 },
);

describe("segment_profile schema", () => {
  it("creates segment_profile with the weekly speed-profile columns", async () => {
    const cols = await sql`SELECT column_name FROM information_schema.columns
      WHERE table_schema='conditions' AND table_name='segment_profile'`;
    expect(cols.map((c) => c.column_name)).toEqual(
      expect.arrayContaining([
        "segment_id",
        "dow",
        "tod_hour",
        "speed_kph",
        "sample_count",
        "computed_at",
      ]),
    );
  }, 30_000);

  it("has a separate hourly keys for stretches of the same directed way", async () => {
    const pk = await sql`
      SELECT kcu.column_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      WHERE tc.table_schema = 'conditions'
        AND tc.table_name = 'segment_profile'
        AND tc.constraint_type = 'PRIMARY KEY'
      ORDER BY kcu.ordinal_position`;
    expect(pk.map((r) => r.column_name)).toEqual([
      "segment_id",
      "from_fraction",
      "to_fraction",
      "dow",
      "tod_hour",
    ]);
  }, 30_000);

  it("reads by segment through the primary key alone", async () => {
    const idx =
      await sql`SELECT indexname FROM pg_indexes WHERE schemaname='conditions' AND tablename='segment_profile' ORDER BY indexname`;
    // Receipt lookups for erasure are orthogonal to the segment lookup.
    expect(idx.map((row) => row.indexname)).toEqual([
      "segment_profile_multiple_receipts_idx",
      "segment_profile_pkey",
      "segment_profile_single_receipt_idx",
    ]);
  }, 30_000);

  it("rejects omitted or empty coverage", async () => {
    await expect(sql`INSERT INTO conditions.segment_profile
      (segment_id,dow,tod_hour,speed_kph,sample_count,computed_at)
      VALUES ('91:f',1,7,20,20,now())`).rejects.toMatchObject({ code: "23502" });
    await expect(sql`INSERT INTO conditions.segment_profile
      (segment_id,from_fraction,to_fraction,dow,tod_hour,speed_kph,sample_count,computed_at)
      VALUES ('91:f',0.4,0.4,1,7,20,20,now())`).rejects.toMatchObject({ code: "23514" });
  });
  it("round-trips a segment_profile row", async () => {
    await sql`
      INSERT INTO conditions.segment_profile
        (segment_id, from_fraction, to_fraction, dow, tod_hour, speed_kph, sample_count, computed_at)
      VALUES ('999:f', 0, 1, 1, 8, 42.5, 12, now())`;

    const rows = await sql<{ segment_id: string; dow: number; tod_hour: number }[]>`
      SELECT segment_id, dow, tod_hour FROM conditions.segment_profile WHERE segment_id = '999:f'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ segment_id: "999:f", dow: 1, tod_hour: 8 });
  }, 30_000);
});
