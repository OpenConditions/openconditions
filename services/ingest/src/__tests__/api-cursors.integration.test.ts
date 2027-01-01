import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openApiDocument } from "../api/openapi.js";
import { registerApiRoutes } from "../api/routes.js";
import { facilitiesRegistry, NOW, STATION, writeFacilities } from "./helpers/facilities.js";

let db: TestDatabase;
const app = Fastify();

beforeAll(async () => {
  db = await createTestDatabase();
  await writeFacilities(db.sql);
  registerApiRoutes(app, db.sql, { registry: facilitiesRegistry, now: () => new Date(NOW) });
}, 120_000);

afterAll(async () => {
  await app.close();
  await db?.close();
}, 30_000);

interface Operation {
  parameters?: { name: string; description?: string; schema?: { description?: string } }[];
}

/** Every route that takes a cursor, by the description of the API. */
const paged = Object.entries(
  openApiDocument()["paths"] as Record<string, Record<string, Operation>>,
).flatMap(([path, operations]) =>
  Object.values(operations).flatMap(({ parameters }) => {
    const cursor = parameters?.find((p) => p.name === "cursor");
    return cursor === undefined ? [] : [{ path, cursor }];
  }),
);

const SERIES = `subject=${encodeURIComponent(STATION)}&component=e5&property=fuel.price`;
const RANGE = "from=2026-09-01T00:00:00Z";
const QUERIES: Readonly<Record<string, readonly string[]>> = {
  "/observations": [`${SERIES}&${RANGE}&resolution=raw`, `${SERIES}&${RANGE}&resolution=daily`],
};

it("describes every cursor as opaque", () => {
  expect(paged.map((p) => p.path)).toContain("/observations/latest");
  for (const { path, cursor } of paged) {
    expect(`${cursor.description} ${cursor.schema?.description}`, path).toMatch(/opaque/);
  }
});

it.each(paged)(
  "refuses what is no cursor of $path before the database has to",
  async ({ path }) => {
    for (const query of QUERIES[path] ?? [""]) {
      for (const cursor of [
        "1".repeat(22),
        "9223372036854775808",
        `received:${"9".repeat(22)}`,
        "received:x y",
        "nonsense",
        "-infinity",
        "2026-13-45T99:00:00.000Z",
        "2026-09-01T00:00:00.000Z|nonsense",
        "oc:situation:a:\0",
      ]) {
        const url = `${path}?${query}&cursor=${encodeURIComponent(cursor)}`;
        const res = await app.inject({ url });
        expect([res.statusCode, res.body], url).toEqual([400, expect.stringMatching(/cursor|NUL/)]);
      }
    }
  },
);

it("takes back every cursor it gives out", async () => {
  for (const url of [
    "/situations?",
    "/features?",
    "/features?canonical=1",
    "/offers?",
    "/observations/latest?",
    `/observations?${SERIES}&${RANGE}&resolution=raw`,
  ]) {
    const seen: unknown[] = [];
    let next: string | null = null;
    do {
      const cursor: string = next === null ? "" : `&cursor=${encodeURIComponent(next)}`;
      const res = await app.inject({ url: `${url}&limit=1${cursor}` });
      expect(res.statusCode, `${url}${cursor}`).toBe(200);
      seen.push(...(res.json().records as unknown[]));
      next = res.json().next;
    } while (next !== null && seen.length < 5);
    expect(new Set(seen.map((r) => (r as { id: string }).id)).size, url).toBe(seen.length);
  }
});
