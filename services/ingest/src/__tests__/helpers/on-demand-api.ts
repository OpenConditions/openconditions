import type { CatalogFeed, CredentialValues } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect } from "vitest";
import { registerApiRoutes } from "../../api/routes.js";
import { registerScope } from "../../api/scope.js";
import { approveFeed, testAuthority } from "./authority.js";
import { heldFor } from "./credentials.js";
import { fakeLookup } from "./on-demand.js";

type Rec = Record<string, unknown>;
type FeaturePage = Rec & { records: Rec[]; latest?: Record<string, Rec[]>; coverage?: Rec };

export async function getFeatures<T extends FeaturePage = FeaturePage>(
  app: FastifyInstance,
  token: string,
  url: string,
  operator: boolean,
): Promise<T> {
  const res = await app.inject({
    method: "GET",
    url,
    ...(operator ? { headers: { authorization: `Bearer ${token}` } } : {}),
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<T>();
}

/** Each suite owns its server and database. Stored-only sources never participate in read-through. */
export function useOnDemandApi({
  now,
  token,
  feeds,
  stored = [],
  fetch,
  credentials,
}: {
  now: Date;
  token: string;
  feeds: CatalogFeed[];
  stored?: CatalogFeed[];
  fetch: typeof globalThis.fetch;
  credentials: CredentialValues;
}) {
  let db: TestDatabase;
  const app = Fastify();
  beforeAll(async () => {
    db = await createTestDatabase();
    const registry = productionRegistry();
    await ensureObservationPartitions(db.sql, { classes: retentionClasses(registry), now });
    await syncSources(
      db.sql,
      [...feeds, ...stored].map((feed) => ({ ...feed })),
    );
    for (const feed of feeds) await approveFeed(db.sql, feed);
    registerScope(app, token);
    registerApiRoutes(app, db.sql, {
      registry,
      now: () => now,
      onDemand: {
        authority: await testAuthority(db.sql),
        catalog: { feeds },
        fetch,
        lookup: fakeLookup,
        deadlineMs: 10_000,
        instanceId: "test.local",
        ...heldFor(feeds, credentials),
      },
    });
    await app.ready();
  }, 120_000);
  afterAll(async () => {
    try {
      await app.close();
    } finally {
      await db?.close();
    }
  }, 30_000);
  return {
    get sql() {
      return db.sql;
    },
    get: <T extends FeaturePage = FeaturePage>(url: string, operator: boolean) =>
      getFeatures<T>(
        app,
        token,
        `${url}${url.includes("?") ? "&" : "?"}acquisition=interactive&acquireSource=${feeds.map((f) => f.id).join(",")}`,
        operator,
      ),
  };
}
