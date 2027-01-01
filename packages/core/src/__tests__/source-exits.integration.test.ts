import { createTestDatabase, storedPolicy, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type ExitPolicy, withheldExits } from "../source-exits.js";

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 120_000);
afterAll(async () => {
  await db?.close();
});

const PERMISSIONS = ["yes", "no", "unknown"] as const;

/** Every policy the rules can tell apart. */
function* policies(): Generator<ExitPolicy> {
  for (const display of PERMISSIONS)
    for (const redistribute of PERMISSIONS)
      for (const derive of PERMISSIONS)
        for (const retain of PERMISSIONS)
          for (const shareAlike of [false, true])
            yield {
              permissions: { display, redistribute, derive, retain },
              duties: { shareAlike },
            };
}

it("the database withholds what the rules say, for every policy, and nothing else can be stored", async () => {
  const all = [...policies()];
  const rows = all.map((policy, n) => {
    const base = storedPolicy(policy.permissions);
    return { id: `p${n}`, policy: { ...base, duties: { ...base.duties, ...policy.duties } } };
  });
  await db.sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, operator,
      license, attribution, cadence_sec, freshness_window_sec, effective_policy)
    SELECT r.id, 'roads', 'csv', 'flow', 'bulk', 'operator', 'test', 'CC0-1.0', 'test', 300, 900,
           r.policy
      FROM jsonb_to_recordset(${db.sql.json(rows)}) AS r(id text, policy jsonb)`;
  const stored = await db.sql<{ id: string; withheld: string[] }[]>`
    SELECT id, withheld FROM conditions.source`;
  expect(new Map(stored.map((r) => [r.id, r.withheld]))).toEqual(
    new Map(all.map((policy, n) => [`p${n}`, withheldExits(policy)])),
  );
  await expect(db.sql`UPDATE conditions.source SET withheld = '{}'`.execute()).rejects.toThrow(
    /can only be updated to DEFAULT/,
  );
});

it("a row written without a policy gives nothing out that needs a grant", async () => {
  await db.sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, operator,
      license, attribution, cadence_sec, freshness_window_sec)
    VALUES ('bare', 'roads', 'csv', 'flow', 'bulk', 'operator', 'test', 'CC0-1.0', 'test', 300, 900)`;
  expect(await db.sql`SELECT withheld FROM conditions.source WHERE id = 'bare'`).toEqual([
    { withheld: ["share", "copy", "share_derived"] },
  ]);
});
