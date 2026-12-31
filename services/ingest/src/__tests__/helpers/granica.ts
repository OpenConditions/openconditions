import { readFileSync } from "node:fs";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, expect } from "vitest";
import { registerApiRoutes } from "../../api/routes.js";
import { registerScope } from "../../api/scope.js";
import { createRoleState } from "../../pipeline/run.js";
import { runSource } from "./authority.js";
import { repoFeed } from "./catalog.js";

const feed = repoFeed("pl-granica-waits");
const registry = productionRegistry();

export function useGranicaCapture(now: string, { subscribe = false } = {}) {
  const body = readFileSync(
    new URL(
      `../../../../../packages/border/src/__tests__/fixtures/granica-${now.slice(0, 10)}.html.txt`,
      import.meta.url,
    ),
    "utf8",
  );
  let db: TestDatabase;
  const app = Fastify();
  let roles = createRoleState();
  const validators: (string | null)[] = [];
  const poll = (payload: string | null = body, status = 200) =>
    runSource(feed, {
      sql: db.sql,
      now: () => now,
      roles,
      model: { registry, instanceId: "test.local" },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: (async (_url, init) => {
        validators.push(new Headers(init?.headers).get("if-none-match"));
        return new Response(payload, { status, headers: { etag: '"granica-fixed"' } });
      }) as typeof fetch,
    });
  beforeAll(async () => {
    db = await createTestDatabase();
    await syncSources(db.sql, [feed]);
    if (subscribe)
      await db.sql`INSERT INTO conditions.federation_subscription (id, peer_id, delivery_mode, filter, created_at, updated_at) VALUES ('granica', 'granica-peer', 'pull', ${db.sql.json({ properties: ["border.wait"] })}, now(), now())`;
    await ensureObservationPartitions(db.sql, {
      classes: retentionClasses(registry),
      now: new Date(now),
    });
    registerScope(app, "operator-token-granica-integration-0123456789");
    registerApiRoutes(app, db.sql, { registry, now: () => new Date(now) });
    await app.ready();
  });
  afterAll(async () => {
    try {
      await app.close();
    } finally {
      await db?.close();
    }
  });
  const get = async (url: string) => {
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  async function firstPoll() {
    const first = await poll();
    expect(first.error).toBeUndefined();
    const sourceRows = (await get("/observations/latest?property=border.wait")).records;
    expect(sourceRows).toHaveLength(6);
    expect(
      (await get("/observations/latest?property=border.wait&canonical=1")).records,
    ).toHaveLength(6);
    const initial = await get("/features?kind=border_crossing&expand=latest,components");
    expect(initial.records).toHaveLength(3);
    expect(Object.values(initial.latest).flat()).toHaveLength(6);
    expect(JSON.stringify(initial)).toContain("Ministerstwo Finansów");
    expect(JSON.stringify(initial)).toContain("CC0-1.0");
    expect(JSON.stringify(initial)).toContain("maximumPermissibleGrossMass");

    return { sourceRows, initial };
  }
  const readings = () =>
    db.sql`SELECT series_id, reading FROM conditions.observation_latest WHERE source_id = ${feed.id} ORDER BY series_id`;
  async function refresh(at: string) {
    expect((await poll()).notDue).toBe(true);
    expect(validators).toHaveLength(1);
    now = at;
    expect((await poll()).error).toBeUndefined();
    expect(validators.at(-1)).toBe('"granica-fixed"');

    return readings();
  }
  async function checkExpiry(expiresAt: string, outageAt: string) {
    now = expiresAt;
    expect((await poll()).error).toBeUndefined();
    for (const canonical of ["", "&canonical=1"]) {
      expect((await get(`/observations/latest?property=border.wait${canonical}`)).records).toEqual(
        [],
      );
      const features = await get(
        `/features?kind=border_crossing&expand=latest,components${canonical}`,
      );
      expect(features.records).toHaveLength(3);
      expect(Object.values(features.latest).flat()).toEqual([]);
    }
    now = outageAt;
    expect((await poll("unavailable", 500)).error).toBeDefined();
    expect((await get("/features?kind=border_crossing")).records).toHaveLength(3);
    const [persisted] =
      await db.sql`SELECT count(*)::int AS n FROM conditions.observation_latest WHERE source_id = ${feed.id}`;
    expect(persisted!.n).toBe(6);
  }
  return {
    body,
    poll,
    get,
    firstPoll,
    refresh,
    readings,
    checkExpiry,
    registry,
    get sql() {
      return db.sql;
    },
    setTime(at: string) {
      now = at;
    },
    restart() {
      roles = createRoleState();
    },
  };
}
