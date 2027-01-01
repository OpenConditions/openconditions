import type postgres from "postgres";

/**
 * Puts a clock of the test's in the place of the database's own
 * (`conditions.trusted_now()`), which is what decides whether a grant still
 * lets anyone see anything. A test that lives at a time of its own needs it:
 * by the real clock every grant of its time is long over. Until it is set, or
 * once set to null, only the instant a reader asks about counts. Returns what
 * sets it. Test-only: nothing in the product can move that clock.
 */
export async function trustedClock(
  sql: postgres.Sql,
): Promise<(at: string | null) => Promise<void>> {
  await sql.unsafe(`
    CREATE SCHEMA IF NOT EXISTS test_clock;
    CREATE TABLE IF NOT EXISTS test_clock.at (at timestamptz);
    CREATE OR REPLACE FUNCTION conditions.trusted_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$
      SELECT COALESCE((SELECT at FROM test_clock.at), '-infinity')
    $$;`);
  return async (at) => {
    await sql.begin(async (tx) => {
      await tx`DELETE FROM test_clock.at`;
      if (at !== null) await tx`INSERT INTO test_clock.at VALUES (${at})`;
    });
  };
}
