import { createFetchState } from "@openconditions/ingest-framework";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase } from "@openconditions/test-database";
import { expect, it, onTestFinished } from "vitest";
import { qualifications } from "../capacity/telemetry.js";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { EMPTY, ROADWORKS, roadworks } from "./helpers/road-restriction-fixtures.js";
import { testStorage } from "./helpers/storage.js";

it("keeps a quiet four-part inventory qualified, measures identical bodies and renews no missing partition", async () => {
  const db = await createTestDatabase();
  onTestFinished(() => db.close());
  const { sql } = db;
  const src = repoFeed("fi-digitraffic-events");
  await syncSources(sql, [src]);
  await sql`INSERT INTO conditions.instance_state (revision,capacity) VALUES (1,'{"databaseBytes":100000000000}') ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
  const storage = await testStorage(sql);
  const roles = createRoleState();
  const fetchState = createFetchState();
  const sample = async () => (await qualifications(sql, [src.id])).get(src.id)?.sample;
  const clock = Date.parse("2026-09-12T07:14:00Z");
  let tick = 0;
  let cadenceSec = 120;
  let payload = roadworks();
  let extra = 0;
  const poll = (mode: "conditional" | "body" | "missing" = "body") => {
    const at = new Date(clock + tick++ * 300_000).toISOString();
    // Exercise the scheduled high-volume gate on the captured, otherwise small inventory.
    const feed = {
      ...src,
      cadenceSec,
      endpoints: { main: { ...src.endpoints["main"]!, cadenceSec, maxResponseBytes: 2 ** 24 } },
    };
    return runSource(feed, {
      sql,
      storage,
      roles,
      fetchState,
      now: () => at,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (input, init) => {
        const road = String(input).startsWith(ROADWORKS);
        if (road && mode === "missing") return new Response(null, { status: 404 });
        if (mode === "conditional" && new Headers(init?.headers).has("if-none-match"))
          return new Response(null, { status: 304 });
        return new Response(JSON.stringify(road ? payload : EMPTY) + " ".repeat(extra), {
          headers: { etag: '"v1"', "content-type": "application/json" },
        });
      },
    });
  };
  expect(await poll()).toMatchObject({ outcome: "changed", inserted: 5 });
  const cold = (await sample())!;
  expect(cold.outputs).toBe(5);
  for (let day = 1; day <= 8; day++) {
    await sql`UPDATE conditions.storage_qualification SET measured_at=measured_at-interval '1 day'`;
    expect(await poll("conditional")).toMatchObject({ outcome: "validated_unchanged" });
    expect((await sample())?.bytes).toBe(cold.bytes);
  }
  extra = 1000;
  expect(await poll()).toMatchObject({ outcome: "changed", inserted: 0, updated: 0 });
  expect((await sample())?.bytes).toBe(cold.bytes + 4000);
  // A timer change reprices the measured poll and keeps its validators.
  cadenceSec = 300;
  expect(await poll("conditional")).toMatchObject({ outcome: "validated_unchanged" });
  expect(await sample()).toMatchObject({ outputs: 5, bytes: cold.bytes + 4000, cadenceSec });
  payload.features.pop();
  expect(await poll()).toMatchObject({ deleted: 1, inserted: 0, updated: 0 });
  const before = await sql`SELECT measured_at FROM conditions.storage_qualification`;
  expect((await poll("missing")).error).toBeDefined();
  expect(await sql`SELECT measured_at FROM conditions.storage_qualification`).toEqual(before);
  expect(await sql`SELECT 1 FROM conditions.situation WHERE tombstoned_at IS NULL`).toHaveLength(4);
  payload = { ...payload, features: [] };
  expect(await poll()).toMatchObject({ outcome: "complete_empty", deleted: 4 });
  expect(await sql`SELECT 1 FROM conditions.situation WHERE tombstoned_at IS NULL`).toHaveLength(0);
  await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${src.id}`;
  // A fresh trial of the same reader must measure a body, even with usable validators.
  expect(await poll("conditional")).toMatchObject({ outcome: "complete_empty", deleted: 0 });
  expect(await sample()).toMatchObject({ outputs: 0, growthBytes: 0 });
}, 60_000);
