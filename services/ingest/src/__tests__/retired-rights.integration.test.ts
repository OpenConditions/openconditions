import type { Catalog, CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { reconcileFederation } from "@openconditions/storage";
import type { TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { loadCheckoutCatalog } from "../domains.js";
import { decider, type Selected } from "./helpers/decisions.js";
import { startOutboxDatabase } from "./helpers/outbox-database.integration.js";
import { readWholeOutbox } from "./helpers/read-outbox.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

/**
 * Stopping a feed and withdrawing a right are two things: the first leaves
 * what is stored as it was, the second applies to it at once, also when one
 * release does both.
 */
const FEED = "fi-digitraffic-events";
const TOKEN = "operator-token-of-at-least-32-characters";

let db: TestDatabase;
let sql: postgres.Sql;
let app: ReturnType<typeof Fastify>;
let catalog: Catalog;

beforeAll(async () => {
  catalog = loadCheckoutCatalog();
  db = await startOutboxDatabase("retired-rights.integration.test.ts");
  sql = db.sql;
  app = Fastify();
  registerScope(app, TOKEN);
  registerApiRoutes(app, sql, { registry: productionRegistry() });
}, 120_000);
afterAll(async () => {
  await app?.close();
  await db?.close();
}, 30_000);

const start = (release: Catalog, selected: Selected) => decider(sql).select(release, selected);

const served = async (headers = {}) => {
  const res = await app.inject({ url: `/situations?source=${FEED}`, headers });
  return (res.json() as { records: { id: string }[] }).records.length;
};
const operator = { authorization: `Bearer ${TOKEN}` };
const shared = async () => {
  const page = await readWholeOutbox(sql, new Date().toISOString());
  return page.orderedItems.map((item) => (item as unknown as { operation: string }).operation);
};

it("keeps a paused feed's records, and applies a restriction that comes with its disabling at once", async () => {
  expect((await start(catalog, { [FEED]: {} })).bulk.map((f) => f.id)).toEqual([FEED]);
  await writeSituations(sql, FEED, [situationDraft("S1", {}, FEED)]);
  expect([await served(), await served(operator)]).toEqual([1, 1]);
  expect(await shared()).toEqual(["create"]);

  // Deselected: nothing more is asked for, and what is stored stays as it was.
  expect((await start(catalog, {})).bulk).toEqual([]);
  expect([await served(), await served(operator)]).toEqual([1, 1]);
  expect((await reconcileFederation(sql)).journalled).toBe(0);
  expect(await shared()).toEqual(["create"]);

  const { end: prior } = await readWholeOutbox(sql, new Date().toISOString());
  const retired: CatalogFeed = {
    ...catalog.feeds.find((f) => f.id === FEED)!,
    disabled: { reason: "the publisher withdrew redistribution", since: "2026-12-30" },
    restricted: true,
  };
  retired.rights = { ...retired.rights, redistribution: false };
  await start(
    {
      ...catalog,
      feeds: catalog.feeds.filter((f) => f.id !== FEED),
      sources: catalog.sources.filter((f) => f.id !== FEED),
      disabled: [...catalog.disabled, retired],
    },
    { [FEED]: {} },
  );
  const [row] = await sql<
    { active: boolean; restricted: boolean; rights: { redistribution: boolean } }[]
  >`SELECT active, withheld @> '{share}' AS restricted, rights FROM conditions.source WHERE id = ${FEED}`;
  expect(row).toMatchObject({ active: false, restricted: true, rights: { redistribution: false } });
  // Before the repair ran: withheld from the public and from peers, kept for the operator.
  expect([await served(), await served(operator)]).toEqual([0, 1]);
  expect(await shared()).toEqual([]);

  await reconcileFederation(sql);
  // A peer caught up before the withdrawal must reset. Even a delete
  // would reveal a record ID that the publisher no longer allows us to send.
  const page = await readWholeOutbox(sql, new Date().toISOString(), prior);
  expect(page.orderedItems).toEqual([]);
  expect(page.gaps).toEqual([{ reason: "restricted", reset: true }]);
  expect(page.end).not.toBe(prior);
  expect(await shared()).toEqual([]);
  expect(await served(operator)).toBe(1);
}, 60_000);
