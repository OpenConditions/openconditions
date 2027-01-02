import { createFetchState } from "@openconditions/ingest-framework";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase } from "@openconditions/test-database";
import { expect, it, onTestFinished } from "vitest";
import { qualifications } from "../capacity/trials.js";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { EMPTY, ROADWORKS, roadworks } from "./helpers/road-restriction-fixtures.js";
import { testStorage } from "./helpers/storage.js";

/** A publisher of four partitions that mostly says that nothing changed, polled as a high-volume feed. */
async function inventory() {
  const db = await createTestDatabase();
  onTestFinished(() => db.close());
  const { sql } = db;
  const src = repoFeed("fi-digitraffic-events");
  await syncSources(sql, [src]);
  await sql`INSERT INTO conditions.instance_state (revision,capacity) VALUES (1,'{"databaseBytes":100000000000}') ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
  const storage = await testStorage(sql);
  const roles = createRoleState();
  const fetchState = createFetchState();
  const trial = async () => (await qualifications(sql, [src.id])).get(src.id);
  const sample = async () => (await trial())?.sample;
  const state = async () => (await trial())?.state;
  const clock = Date.parse("2026-09-12T07:14:00Z");
  let tick = 0;
  const says = { cadenceSec: 120, payload: roadworks(), extra: 0 };
  const poll = (mode: "conditional" | "body" | "missing" = "body") => {
    const at = new Date(clock + tick++ * 300_000).toISOString();
    // Exercise the scheduled high-volume gate on the captured, otherwise small inventory.
    const feed = {
      ...src,
      cadenceSec: says.cadenceSec,
      endpoints: {
        main: {
          ...src.endpoints["main"]!,
          cadenceSec: says.cadenceSec,
          maxResponseBytes: 2 ** 24,
        },
      },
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
        return new Response(JSON.stringify(road ? says.payload : EMPTY) + " ".repeat(says.extra), {
          headers: { etag: '"v1"', "content-type": "application/json" },
        });
      },
    });
  };
  return { sql, poll, sample, state, says };
}

it("keeps a quiet four-part inventory measured through 304s, identical bodies and withdrawals", async () => {
  const { sql, poll, sample, state, says } = await inventory();
  expect(await poll()).toMatchObject({ outcome: "changed", inserted: 5 });
  const cold = (await sample())!;
  expect(cold.outputs).toBe(5);
  // However long nothing changes, the measurement stands.
  await sql`UPDATE conditions.storage_qualification SET measured_at=measured_at-interval '30 days'`;
  for (let n = 0; n < 2; n++)
    expect(await poll("conditional")).toMatchObject({ outcome: "validated_unchanged" });
  says.extra = 1000;
  expect(await poll()).toMatchObject({ outcome: "changed", inserted: 0, updated: 0 });
  // A timer change neither ends it nor the validators.
  says.cadenceSec = 300;
  expect(await poll("conditional")).toMatchObject({ outcome: "validated_unchanged" });
  says.payload.features.pop();
  expect(await poll()).toMatchObject({ deleted: 1, inserted: 0, updated: 0 });
  expect((await poll("missing")).error).toBeDefined();
  expect(await sql`SELECT 1 FROM conditions.situation WHERE tombstoned_at IS NULL`).toHaveLength(4);
  says.payload = { ...says.payload, features: [] };
  for (let n = 0; n < 2; n++) expect((await poll()).error).toMatch(/shrank from 4 to 0/);
  expect(await poll()).toMatchObject({ outcome: "complete_empty", deleted: 4 });
  expect(await sql`SELECT 1 FROM conditions.situation WHERE tombstoned_at IS NULL`).toHaveLength(0);
  expect(await state()).toBe("qualified");
  expect(await sample()).toEqual(cold);
}, 60_000);

it("measures a quiet inventory again only once it is read another way", async () => {
  const { sql, poll, state } = await inventory();
  await poll();
  expect(await state()).toBe("qualified");
  await sql`UPDATE conditions.storage_qualification SET reading='another reader', measured_at=NULL`;
  // The same requests: the new reader may hear that nothing changed, and decodes what is held.
  expect(await poll("missing")).toMatchObject({ error: expect.any(String) });
  expect(await state()).toBe("failed");
  await sql`UPDATE conditions.storage_qualification SET retry_at=now()`;
  expect(await poll("conditional")).toMatchObject({ outcome: "changed" });
  expect(await state()).toBe("qualified");
}, 60_000);
