/**
 * An installation that lost its database and came back from its setup, with a
 * peer that read from it all along: A publishes, B receives.
 */
import { listSituations } from "@openconditions/core";
import type postgres from "postgres";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PULL_ROUTES } from "../pull-routes.js";
import { situationDraft } from "./ndw-fixtures.js";
import {
  EVENTS,
  introduce,
  Network,
  poll,
  prepare,
  publishCatalogue,
  restored,
  type Service,
  start,
} from "./service-fixtures.integration.js";

const A = "a.example.org";
const B = "b.example.org";

let net: Network;
let ahead: number;
const clock = { now: () => new Date(Date.now() + ahead * 1000).toISOString() };
let a: Service;
let b: Service;
let running: Service[];

const startA = async (prepared: Awaited<ReturnType<typeof prepare>>, bKey: Service["key"]) => {
  const service = await start(net, prepared, [{ id: B, key: bKey }], clock);
  running.push(service);
  return service;
};
const startB = async (prepared: Awaited<ReturnType<typeof prepare>>, aKey: Service["key"]) => {
  const receive = [{ source: EVENTS, coverage: { situation: "events" } }];
  const service = await start(net, prepared, [{ id: A, key: aKey, over: { receive } }], clock);
  running.push(service);
  return service;
};

beforeEach(async () => {
  net = new Network();
  ahead = 0;
  running = [];
  const [pa, pb] = await Promise.all([prepare(A), prepare(B)]);
  a = await startA(pa, pb.key);
  b = await startB(pb, pa.key);
  await publishCatalogue(a);
  await introduce(net, [a, b]);
  await poll(a, EVENTS, clock.now(), {
    situations: [situationDraft("lasting"), situationDraft("ended-meanwhile")],
  });
}, 120_000);

afterEach(async () => {
  for (const service of running) await service.close();
});

const runner = (sql: postgres.Sql) => ({
  execute: async <T>(query: string, params: unknown[] = []) =>
    (await sql.unsafe(query, params as never[])) as T,
});
const shown = async ({ sql }: Service) => {
  const { records } = await listSituations(runner(sql), {
    scope: "public",
    sources: [EVENTS],
    at: new Date(clock.now()),
    limit: 100,
  });
  return records.map((r) => (r["provenance"] as { recordId: string }).recordId).sort();
};
const happened = async ({ sql }: Service) =>
  (
    await sql<{ operation: string; id: string }[]>`
      SELECT operation, split_part(record_id, ':', 4) AS id FROM conditions.peer_event
       ORDER BY received_at, version, ordinal`
  ).map(({ operation, id }) => `${operation} ${id}`);
const epochOf = async ({ sql }: Pick<Service, "sql">) =>
  (
    await sql<{ epoch: string }[]>`SELECT epoch::text AS epoch FROM conditions.federation_journal`
  )[0]?.epoch;
const historySeen = async () =>
  (
    await b.sql<{ epoch: string }[]>`
      SELECT epoch::text AS epoch FROM conditions.peer_history WHERE peer_instance_id = ${A}`
  )[0]?.epoch;

it("is no withdrawal to its peer, which hides what it read until the publisher has read it again", async () => {
  const pull = await b.settle(A);
  expect(await shown(b)).toEqual(["ended-meanwhile", "lasting"]);
  const before = await happened(b);

  // A is lost, and starts from its setup: known by the same name and key, with nothing to give.
  const back = await restored(a);
  const again = await startA(back, b.key);
  await publishCatalogue(again);
  expect(await epochOf(again)).not.toBe(await epochOf(a));
  await introduce(net, [again, b]);
  ahead += 125;
  b.log.length = 0;
  net.seen.length = 0;
  await b.settle(A, pull);
  expect(await shown(b)).toEqual([]);
  expect(b.log.join("\n")).toMatch(/not_published|pending|rebuild/);
  // Not one page was made of a source that is not read whole yet, and nothing ended or was erased.
  const paths = net.seen.filter((e) => e.from === B && e.status === 200).map((e) => e.path);
  expect(paths).not.toContain(PULL_ROUTES.current);
  expect(await happened(b)).toEqual(before);
  expect(
    await b.sql`SELECT 1 FROM conditions.federation_tombstone
                UNION ALL SELECT 1 FROM conditions.peer_event WHERE operation = 'delete'`,
  ).toHaveLength(0);

  await poll(again, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
  ahead += 3700;
  await poll(again, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
  await b.settle(A, pull);
  expect(await shown(b)).toEqual(["lasting"]);
  expect(await historySeen()).toBe(await epochOf(again));
  // Nobody can say any more when the other one ended: the events have a gap, and no end made up.
  expect((await happened(b)).filter((e) => e.startsWith("delete"))).toEqual([]);
  expect(await b.sql`SELECT reason FROM conditions.peer_event_gap`).toEqual([
    { reason: "restore" },
  ]);
});

it("is the one its peer believes when the lost one comes back and runs beside it", async () => {
  await b.settle(A);
  const lost = net.ports.get(A) as number;
  const back = await restored(a);
  const again = await startA(back, b.key);
  await publishCatalogue(again);
  await introduce(net, [again, b]);
  await poll(again, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
  ahead += 125;
  const pull = await b.settle(A);
  expect(await shown(b)).toEqual(["lasting"]);

  // The name leads to the lost one again, which goes on polling.
  const replaced = net.ports.get(A) as number;
  net.ports.set(A, lost);
  await poll(a, EVENTS, clock.now(), {
    situations: [situationDraft("lasting"), situationDraft("of-the-lost-one")],
  });
  ahead += 125;
  b.log.length = 0;
  const [known] = [...b.peers.forExchange("all")];
  expect(await pull.round(known as never)).toBeGreaterThan(0);
  expect(await b.pull(A).round(known as never)).toBeGreaterThan(0);
  expect(b.log.join("\n")).toContain(`two installations run as ${A}, and this one is the earlier`);
  expect(await shown(b)).toEqual(["lasting"]);
  expect(await historySeen()).toBe(await epochOf(again));

  net.ports.set(A, replaced);
  ahead += 125;
  await poll(again, EVENTS, clock.now(), {
    situations: [situationDraft("lasting"), situationDraft("later")],
  });
  await b.settle(A);
  expect(await shown(b)).toEqual(["lasting", "later"]);
});

it("reads its peers from the start, under grants of its own", async () => {
  await b.settle(A);
  const back = await restored(b);
  const again = await startB(back, a.key);
  await introduce(net, [a, again]);
  ahead += 125;
  await poll(a, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
  await again.settle(A);
  expect(await shown(again)).toEqual(["lasting"]);
  // What the publisher still has of its events comes with them, in order.
  expect(await happened(again)).toEqual([
    "create lasting",
    "create ended-meanwhile",
    "delete ended-meanwhile",
  ]);
});
