import { eraseRecord, publishSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it } from "vitest";
import { advanceClocks } from "../pipeline/report-clocks.js";
import { registry } from "./helpers/situations.js";

const SOURCE = "xx-clocked-feed";
const gone = `oc:situation:${SOURCE}:gone`;
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db?.close(), 30_000);

/** An answer with an item for each local id, as its publisher dates it. */
const answer = (published: string, ...ids: string[]) =>
  publishSources(db.sql, [SOURCE], (publication) =>
    advanceClocks(publication, SOURCE, {
      published,
      items: ids.map((id) => ({ id, sent: published, content: id, expiry: "" })),
    }),
  );
const kept = async () =>
  (await db.sql`SELECT item_id AS id FROM conditions.report_clock ORDER BY 1`).map(
    (row) => row["id"],
  );

it("keeps a publisher's clock of every item but those of erased records", async () => {
  await answer("2026-10-01T10:00:00Z", "gone", "kept");
  expect(await kept()).toEqual(["", "gone", "kept"]);
  const ctx = { registry, instanceId: "test.local", now: "2026-10-01T10:01:00Z" };
  expect(await eraseRecord(db.sql, { class: "situation", id: gone }, ctx)).toBe("erased");
  expect(await kept()).toEqual(["", "kept"]);
  // Its publisher goes on stating it, also with an older word than the last.
  await answer("2026-10-01T10:02:00Z", "gone", "kept");
  expect(await kept()).toEqual(["", "kept"]);

  // The clock of the whole answer holds all the same.
  await expect(answer("2026-10-01T10:01:30Z", "gone")).rejects.toThrow(/after one of/);
});
