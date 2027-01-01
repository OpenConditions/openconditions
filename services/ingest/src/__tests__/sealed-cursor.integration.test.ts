import { SecretsKey } from "@openconditions/core/server";
import {
  createTestDatabase,
  setPermissions,
  type TestDatabase,
} from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { facilitiesRegistry, NOW, writeFacilities } from "./helpers/facilities.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

/**
 * A page can end at a record its reader may not see. The cursor then leads on from
 * there, and says nothing of it.
 */
const KEY = SecretsKey.parse("ab".repeat(32));
const SOURCE = "de-autobahn-events";
let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  const { sql } = db;
  await writeFacilities(sql);
  const drafts = ["a", "b", "c", "d"].map((local) => situationDraft(local, {}, SOURCE));
  await writeSituations(sql, SOURCE, drafts);
  // Every second record is under a licence that is not public.
  for (const table of ["situation", "feature", "offer"]) {
    await sql`
      UPDATE conditions.${sql(table)} r
         SET record = jsonb_set(record, '{provenance,attribution,license}',
               to_jsonb(CASE WHEN n.at % 2 = 1 THEN 'ODbL-1.0' ELSE 'CC0-1.0' END))
        FROM (SELECT id, row_number() OVER (ORDER BY id) AS at FROM conditions.${sql(table)}) n
       WHERE n.id = r.id`;
  }
}, 120_000);
afterAll(async () => {
  await db?.close();
});

/** The API of one start of the instance that has `key`. */
function api(secretsKey = KEY) {
  const app = Fastify();
  onTestFinished(() => app.close());
  registerApiRoutes(app, db.sql, {
    registry: facilitiesRegistry,
    now: () => new Date(NOW),
    secretsKey,
  });
  return async (path: string, cursor: string | null, tag?: string) => {
    const url = `/${path}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
    const headers = tag === undefined ? {} : { "if-none-match": tag };
    return app.inject({ url, headers });
  };
}

it.each([
  ["situation", "situations?limit=1"],
  ["situation", "situations?limit=1&order=closures"],
  ["feature", "features?limit=1"],
  ["feature", "features?limit=1&canonical=1"],
  ["offer", "offers?limit=1"],
])("leads past each withheld %s of /%s without a word of it", async (table, path) => {
  const rows = await db.sql<{ id: string }[]>`
    SELECT id FROM conditions.${db.sql(table)}
     WHERE record #>> '{provenance,attribution,license}' = 'ODbL-1.0'`;
  const withheld = rows.map(({ id }) => id);
  expect(withheld.length).toBeGreaterThan(0);
  const served: string[] = [];
  let next: string | null = null;
  let sealed = 0;
  do {
    // Each page by another start of the same instance.
    const res = await api()(path, next);
    expect(res.statusCode, res.body).toBe(200);
    const tag = res.headers["etag"] as string;
    expect((await api()(path, next, tag)).statusCode).toBe(304);
    const page = res.json() as { records: { id: string }[]; next: string | null };
    for (const id of withheld) expect(`${page.next}`).not.toContain(id);
    served.push(...page.records.map(({ id }) => id));
    if (page.next?.startsWith("sealed:")) sealed++;
    next = page.next;
  } while (next !== null);
  expect(sealed).toBeGreaterThan(0);
  const atOnce = (await api()(path.replace("limit=1", "limit=500"), null)).json();
  expect(served).toEqual(atOnce.records.map(({ id }: { id: string }) => id));
  expect(served.length).toBeGreaterThan(0);
});

it("refuses a sealed place that was changed or is another instance's", async () => {
  const { next } = (await api()("situations?limit=1", null)).json() as { next: string };
  expect(next).toMatch(/^sealed:/);
  expect((await api()("situations?limit=1", next)).statusCode).toBe(200);
  const last = next.at(-1) === "A" ? "Q" : "A";
  for (const cursor of [`${next.slice(0, -1)}${last}`, next.slice(0, 20), "sealed:"]) {
    const res = await api()("situations?limit=1", cursor);
    expect([res.statusCode, res.json().issues[0].path]).toEqual([400, "cursor"]);
  }
  const other = api(SecretsKey.parse("cd".repeat(32)));
  expect((await other("situations?limit=1", next)).statusCode).toBe(400);
});

it("seals the place where a long search through a withheld source stops", async () => {
  const { sql } = db;
  const source = "at-private-register";
  await sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, country,
      operator, license, attribution, cadence_sec, freshness_window_sec)
    VALUES (${source}, 'charging', 'csv', 'locations', 'bulk', 'authoritative', 'AT', 'Demo',
      'CC0-1.0', 'Demo', 300, 900)`;
  await setPermissions(sql, source, { display: "yes", redistribute: "no" });
  await sql`
    INSERT INTO conditions.feature (publication_version, selection_version, deadline_version,
      id, record, canonical_id, kind, domain, temporality, source_id, source_record_id, origin,
      access_mode, privacy_class, instance_id, revision, recorded_at, content_hash, fetched_at, lifecycle)
    SELECT 1, 1, 1, id, jsonb_build_object('id', id), id, 'charging_location', 'charging', 'static',
           ${source}, id, 'feed', 'bulk', 'authoritative', 'local', 1, now(), 'h', now(), 'operational'
      FROM (SELECT 'oc:feature:' || ${source} || ':depot-' || lpad(n::text, 5, '0') AS id
              FROM generate_series(1, 20100) n) numbered`;
  const path = `features?limit=1&source=${source}`;
  const first = await api()(path, null);
  expect(first.body).not.toMatch(/depot/);
  expect(first.json()).toEqual({ records: [], next: expect.stringMatching(/^sealed:/) });
  expect((await api()(path, first.json().next)).json()).toEqual({ records: [], next: null });
}, 60_000);
