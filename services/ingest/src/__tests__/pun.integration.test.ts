import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { testStorage } from "./helpers/storage.js";

const capture = JSON.parse(
  readFileSync(
    new URL("../../../../packages/charging/src/__tests__/fixtures/pun-uta.json", import.meta.url),
    "utf8",
  ),
);
const feed = repoFeed("it-agid-pun-charging");
const registry = productionRegistry();
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await syncSources(db.sql, [feed]);
  await db.sql`INSERT INTO conditions.instance_state (revision,capacity) VALUES (1,'{"databaseBytes":100000000000}') ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
}, 120000);
afterAll(async () => {
  await db?.close();
}, 30000);
async function poll(
  shards = [capture],
  mode = "ok",
  signal?: AbortSignal,
  corrupted: string[] = [],
) {
  const bodies = shards.map((s) => Buffer.from(JSON.stringify(s)));
  const files = bodies.map((b, i) => ({
    key: `pun/${String(92090 + i).padStart(6, "0")}.json`,
    size: b.length,
    md5: createHash("md5").update(b).digest("hex"),
  }));
  let manifests = 0;
  return runSource(feed, {
    sql: db.sql,
    storage: await testStorage(db.sql),
    // Without the shards an earlier refused pass verified, which a retry would not request.
    ...(mode === "digest" || mode === "partial" ? { fetchState: createFetchState() } : {}),
    ...(signal ? { signal } : {}),
    env: {},
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("manifest.json")) {
        manifests++;
        return new Response(
          JSON.stringify({
            sources: {
              pun: {
                status: mode === "error" ? "error" : "ok",
                last_run:
                  mode === "mixed" && manifests === 2
                    ? "2026-11-07T07:08:53Z"
                    : "2026-11-06T07:08:53Z",
                files,
              },
            },
          }),
        );
      }
      const index = files.findIndex((f) => url.endsWith(f.key));
      if (mode === "digest" && index === 1) {
        const altered = Buffer.from(bodies[index]!);
        altered[0] = altered[0]! ^ 1;
        expect(altered).toHaveLength(files[index]!.size);
        corrupted.push(files[index]!.key);
        return new Response(altered);
      }
      return mode === "partial" && index === 1
        ? new Response(null, { status: 404 })
        : new Response(bodies[index]);
    },
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    now: () => "2026-11-07T12:00:00Z",
    model: { registry, instanceId: "test.local" },
  });
}
const live = async () =>
  (
    await db.sql<
      { id: string }[]
    >`SELECT id FROM conditions.feature WHERE source_id=${feed.id} AND tombstoned_at IS NULL ORDER BY id`
  ).map((r) => r.id);
it("acquisition → real pipeline → PostGIS → public API; errors retain last-good and only complete mirror subsets withdraw", async () => {
  const first = await poll();
  expect(first.outcome).toBe("changed");
  expect(await live()).toHaveLength(18);
  const before = await live();
  expect(
    await db.sql`SELECT 1 FROM conditions.storage_qualification WHERE source_id=${feed.id} AND measured_at IS NOT NULL`,
  ).toHaveLength(1);
  const corrupted: string[] = [];
  const digest = await poll(
    [capture, { ...capture, punti: capture.punti.slice(0, 1) }],
    "digest",
    undefined,
    corrupted,
  );
  expect(corrupted).toEqual(["pun/092091.json"]);
  expect(digest.error).toContain(
    "generation: size/digest mismatch: https://cruscotto-italia.dati.gov.it/data/pun/092091.json",
  );
  expect(await live()).toEqual(before);
  for (const mode of ["error", "mixed", "partial"]) {
    const result = await poll([capture, capture], mode);
    expect(result.outcome).not.toBe("changed");
    expect(await live()).toEqual(before);
  }
  expect((await poll([{ ...capture, punti: [] }])).outcome).not.toBe("changed");
  expect(await live()).toEqual(before);
  for (const bad of [
    { ...capture.punti[0], lat: null },
    { ...capture.punti[0], id_evse: null },
  ]) {
    const result = await poll([{ ...capture, punti: [...capture.punti.slice(1), bad] }]);
    expect(result.outcome).not.toBe("changed");
    expect(await live()).toEqual(before);
  }
  const app = Fastify();
  registerScope(app, "pun-test-operator-token");
  registerApiRoutes(app, db.sql, { registry, now: () => new Date("2026-11-07T12:00:00Z") });
  await app.ready();
  try {
    const response = await app.inject({
      url: "/features?bbox=8,38,10,41&kind=charging_site&canonical=1",
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("GSE/MASE");
    expect(response.body).not.toContain("charging.evse_status");
    expect(response.body).not.toContain("publicationStatus");
    expect(response.body).not.toContain("snapshotDate");
    expect(response.body).toContain("CC BY 4.0 ex art. 52 c.2 D.Lgs 82/2005 (CAD)");
    const privateResponse = await app.inject({
      url: "/features?bbox=8,38,10,41&kind=charging_site&canonical=1",
      headers: { authorization: "Bearer pun-test-operator-token" },
    });
    expect(privateResponse.statusCode).toBe(200);
    expect(privateResponse.body).toContain("publicationStatus");
    expect(privateResponse.headers["cache-control"]).toBe("private, no-store");
  } finally {
    await app.close();
  }
  const subset = { ...capture, punti: capture.punti.slice(0, 17) };
  expect((await poll([subset])).outcome).toBe("changed");
  expect(await live()).toHaveLength(17);
  const afterSubset = await live();
  const shutdown = new AbortController();
  shutdown.abort(Error("test shutdown"));
  expect((await poll([subset], "ok", shutdown.signal)).outcome).not.toBe("changed");
  expect(await live()).toEqual(afterSubset);
  const [obsRow] = await db.sql<
    { observations: number }[]
  >`SELECT count(*)::int AS observations FROM conditions.observation_latest WHERE source_id=${feed.id}`;
  expect(obsRow?.observations).toBe(0);
}, 120000);
