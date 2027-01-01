import { createFetchState } from "@openconditions/ingest-framework";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it } from "vitest";
import { permitAcquisition } from "../acquisition/permit.js";
import { clearReferenceCaches } from "../pipeline/reference.js";
import { createRoleState, runSource } from "../pipeline/run.js";
import { approveFeed, testAuthority } from "./helpers/authority.js";
import { testFeed } from "./helpers/catalog.js";
import { fakeLookup } from "./helpers/on-demand.js";

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(() => db?.close());

const TABLE = "https://tables.example/stations";
const measured = (operator: string) =>
  permitAcquisition(
    testFeed({
      operator,
      product: "flow",
      format: "fintraffic-tms",
      endpoints: {
        main: { url: "https://flow.example/data", cadenceSec: 60 },
        sites: { url: TABLE, decoder: "fintraffic-stations", cadenceSec: 21600 },
      },
    }),
  );

it("keeps no site table for others that a poll fetched before its approval ended", async () => {
  clearReferenceCaches();
  const [denied, sharing, third] = [measured("denied"), measured("sharing"), measured("third")];
  const authority = await testAuthority(db.sql);
  const asked: string[] = [];
  for (const feed of [denied, sharing, third]) {
    await syncSources(db.sql, [feed]);
    await approveFeed(db.sql, feed);
    const result = await runSource(feed, {
      sql: db.sql,
      authority,
      roles: createRoleState(),
      fetchState: createFetchState(),
      lookup: fakeLookup,
      now: () => "2026-12-01T00:00:00Z",
      fetch: (async (url: string | URL | Request) => {
        if (String(url) !== TABLE) return new Response("down", { status: 503 });
        asked.push(feed.operator);
        if (feed === denied) {
          await db.sql`UPDATE conditions.source_approval SET review = NULL, epoch = epoch + 1
                        WHERE source_id = ${feed.id}`;
        }
        const geometry = { type: "Point", coordinates: [24.94, 60.17, 0] };
        const station = { type: "Feature", id: 1, geometry, properties: { id: 1, name: "vt1" } };
        return Response.json({ type: "FeatureCollection", features: [station] });
      }) as typeof fetch,
    });
    if (feed === denied) expect(result).toMatchObject({ superseded: true });
  }
  // The second had to fetch the table itself; the third could use what that one kept.
  expect(asked).toEqual(["denied", "sharing"]);
});
