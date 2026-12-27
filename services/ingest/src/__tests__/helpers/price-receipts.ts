import type postgres from "postgres";
import { expect } from "vitest";

/** Verify both prices before simulating legacy rows, then check those exact series on replay. */
export async function clearPriceReceipts(sql: postgres.Sql, source: string) {
  const prices = () => sql`SELECT series_id,feature_id,component_key,property,contributor_receipt_id
    FROM conditions.observation_latest WHERE source_id=${source} ORDER BY feature_id`;
  const initial = await prices();
  expect(initial.map((r) => [r.feature_id, r.component_key, r.property])).toEqual(
    ["a", "b"].map((id) => [`oc:feature:${source}:${id}`, "e5", "fuel.price"]),
  );
  for (const row of initial) expect(row.contributor_receipt_id).not.toBeNull();
  await sql`UPDATE conditions.observation_latest SET contributor_receipt_id=NULL WHERE source_id=${source}`;
  const legacy = initial.map((row) => ({ ...row, contributor_receipt_id: null }));
  return async () => {
    expect(await prices()).toEqual(legacy);
  };
}
