import { createTestDatabase } from "@openconditions/test-database";
import { expect, it } from "vitest";
import { listFlagged } from "../reviewer/queue.js";

it("seeks to both parts of the flagged cursor even with a generic plan", async () => {
  let statement = "";
  const db = await createTestDatabase({
    pool: {
      debug: (_, query) => {
        statement = query;
      },
    },
  });
  const { sql } = db;
  try {
    // Five flags per second. Older groups have higher ids.
    await sql`
      INSERT INTO conditions.situation
        (publication_version, selection_version, deadline_version,
        id, record, canonical_id, kind, domain, temporality, source_id, source_record_id,
         origin, access_mode, privacy_class, instance_id, revision, recorded_at, content_hash,
         fetched_at, severity, certainty, planned, validity_status, flagged_at)
      SELECT 1, 1, 1, 's' || g, jsonb_build_object('id', 's' || g), 's' || g, 'closure', 'roads', 'live',
             'one', 's' || g, 'feed', 'bulk', 'authoritative', 'demo', 1, now(), 'h', now(),
             'moderate', 'observed', false, 'active',
             timestamptz '2026-07-12 08:00:00+00' - (g / 5) * interval '1 second'
      FROM generate_series(1, 5000) g`;
    await sql`ANALYZE conditions.situation`;

    const page = await listFlagged(sql, {
      before: "2026-07-12T07:45:00.000Z",
      beforeId: "s4502",
      limit: 3,
    });
    expect(page.items.map((item) => item.record.id)).toEqual(["s4501", "s4500", "s4509"]);

    // A backward index scan can still discard every row before the cursor as a filter.
    const plan = await sql.unsafe(`EXPLAIN (GENERIC_PLAN) ${statement}`);
    expect(plan.map((line) => line["QUERY PLAN"])).toContainEqual(
      expect.stringMatching(/Index Cond: .*\bflagged_at\b.*\bid\b/),
    );
  } finally {
    await db.close();
  }
});
