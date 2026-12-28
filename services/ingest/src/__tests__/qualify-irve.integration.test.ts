import { readFileSync } from "node:fs";
import type { FetchFn } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { checkInstance } from "../ops/qualify-irve.js";
import { runSource } from "../pipeline/run.js";
import { repoFeed } from "./helpers/catalog.js";

const feed = repoFeed("fr-irve-charging");
const NOW = "2026-10-06T02:45:56.000Z";
const SEMUR = [4.33, 47.48, 4.34, 47.5] as const;
const OCEAN = [-20, 40, -19, 41] as const;

const fixture = (name: string) =>
  readFileSync(
    new URL(`../../../../packages/charging/src/__tests__/fixtures/${name}`, import.meta.url),
    "utf8",
  );

/** The dynamic fixture with a column for the aggregator of its first row alone. */
const named = fixture("irve-dynamic.csv")
  .trimEnd()
  .split(/\r?\n/)
  .map((line, i) => `${line},${["origin", "gireve"][i] ?? ""}`)
  .join("\n");

let db: TestDatabase;
let app: ReturnType<typeof Fastify>;
/** The API under a base URL, as the check asks an instance for it. */
const instance: FetchFn = async (input) => {
  const url = new URL(String(input));
  const res = await app.inject({ url: `${url.pathname}${url.search}` });
  return new Response(res.body, { status: res.statusCode });
};

beforeAll(async () => {
  db = await createTestDatabase();
  await syncSources(db.sql, [feed]);
  await ensureObservationPartitions(db.sql, {
    now: new Date(NOW),
    classes: retentionClasses(productionRegistry()),
  });
  const result = await runSource(feed, {
    sql: db.sql,
    now: () => NOW,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === feed.endpoints["main"]?.url) return new Response(fixture("irve-static.csv"));
      if (url === feed.endpoints["status"]?.url) return new Response(named);
      return new Response(fixture("irve-tariffs.csv"));
    }) as typeof fetch,
  });
  expect(result.error).toBeUndefined();
  expect(result.aggregators).toMatchObject({ gireve: { records: 1 } });
  app = Fastify();
  registerApiRoutes(app, db.sql, { registry: productionRegistry(), now: () => new Date(NOW) });
  await app.ready();
}, 120_000);

afterAll(async () => {
  await app?.close();
  await db?.close();
});

it("finds an instance's published sites, statuses and tariffs coherent", async () => {
  const served = await checkInstance("https://instance.test/", instance, [SEMUR]);
  expect(served).toEqual({ sites: 1, problems: [] });
});

it("reports a box without a site, and a status whose component is gone", async () => {
  expect((await checkInstance("https://instance.test", instance, [OCEAN])).problems).toEqual([
    "no site of fr-irve-charging in -20,40,-19,41",
  ]);
  const cut: FetchFn = async (input) => {
    const body = (await (await instance(input)).json()) as {
      records: { components: { key: string }[] }[];
    };
    for (const r of body.records) {
      r.components = r.components.filter((c) => !c.key.startsWith("FRBFCEVDIUF2"));
    }
    return Response.json(body);
  };
  expect((await checkInstance("https://instance.test", cut, [SEMUR])).problems).toEqual([
    expect.stringMatching(/^a status without its component: 1/),
  ]);
});
