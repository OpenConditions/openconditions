import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it } from "vitest";
import { peersToAsk } from "../db.js";

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 120_000);
afterAll(async () => {
  await db?.close();
});

const receive = [
  { selection: { source: "nl-events", coverage: { situation: "current" as const } } },
];

it("has something to ask only of a peer it receives from or holds something of", async () => {
  const subscriber = { instanceId: "subscriber.example.org" };
  const publisher = { instanceId: "publisher.example.org", receive };
  expect(await peersToAsk(db.sql, [])).toEqual([]);
  expect(await peersToAsk(db.sql, [subscriber, { ...subscriber, receive: [] }])).toEqual([]);
  expect(await peersToAsk(db.sql, [subscriber, publisher])).toEqual([publisher.instanceId]);
  // Received no more, and still to be told of erasures. One that is no peer any more is asked nothing.
  for (const origin of [publisher.instanceId, "former.example.org"]) {
    await db.sql`
      INSERT INTO conditions.peer_grant
        (origin, source_id, selection, selection_hash, grant_id, generation, epoch, terms,
         authority_generation, expires_at, shown_until, state, reason, closed_at)
      VALUES (${origin}, 'nl-events', '{}', 'hash', gen_random_uuid(), 1, gen_random_uuid(), '{}',
              1, now(), now(), 'closed', 'released', now())`;
  }
  expect(await peersToAsk(db.sql, [subscriber, { ...publisher, receive: [] }])).toEqual([
    publisher.instanceId,
  ]);
});
