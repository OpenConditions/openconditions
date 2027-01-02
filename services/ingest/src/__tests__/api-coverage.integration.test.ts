import { advanceInstanceRevision, syncSources } from "@openconditions/storage";
import {
  createTestDatabase,
  setPermissions,
  type TestDatabase,
} from "@openconditions/test-database";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { registry, situationDraft, writeSituations } from "./helpers/situations.js";

const TOKEN = "coverage-operator-token";
const [KEPT, DENIED] = ["de-kept-events", "de-denied-events"] as const;
let db: TestDatabase;
let app: FastifyInstance;

beforeAll(async () => {
  db = await createTestDatabase();
  await syncSources(
    db.sql,
    [KEPT, DENIED].map((id) => ({
      id,
      domain: "roads",
      format: "autobahn",
      product: "events",
      tier: "authoritative",
      country: "DE",
      operator: id,
      license: "CC-BY-4.0",
      attribution: id,
      restricted: false,
      cadenceSec: 300,
      freshnessWindowSec: 900,
    })),
  );
  for (const source of [KEPT, DENIED])
    await writeSituations(db.sql, source, [situationDraft("a", {}, source)]);
  app = Fastify();
  registerScope(app, TOKEN);
  // Each time it is read a second later, so every count says another time.
  let clock = Date.now();
  const now = () => {
    clock += 1000;
    return new Date(clock);
  };
  registerApiRoutes(app, db.sql, { registry, now });
  await app.ready();
}, 120_000);
afterAll(async () => {
  await app?.close();
  await db?.close();
});

async function coverage(operator = false) {
  const headers = operator ? { authorization: `Bearer ${TOKEN}` } : {};
  const answer = await app.inject({ method: "GET", url: "/coverage", headers });
  expect(answer.statusCode, answer.body).toBe(200);
  const body = answer.json<{ generatedAt: string; coverage: { sources: string[] }[] }>();
  return { ...body, sources: body.coverage.flatMap(({ sources }) => sources).sort() };
}

it("counts once for the requests of a scope, and anew when something is withdrawn", async () => {
  const [first, second] = await Promise.all([coverage(), coverage()]);
  expect(first.sources).toEqual([DENIED, KEPT]);
  expect(second).toEqual(first);
  expect(await coverage()).toEqual(first);
  // The operator may see more, so its count is its own.
  const operator = await coverage(true);
  expect(operator.generatedAt).not.toBe(first.generatedAt);
  expect(await coverage(true)).toEqual(operator);

  await setPermissions(db.sql, DENIED, { redistribute: "no" });
  await db.sql.begin((tx) => advanceInstanceRevision(tx, { restricts: true }));
  const after = await coverage();
  expect(after.sources).toEqual([KEPT]);
  expect(Date.parse(after.generatedAt)).toBeGreaterThan(Date.parse(first.generatedAt));
  expect((await coverage(true)).sources).toEqual([DENIED, KEPT]);
});
