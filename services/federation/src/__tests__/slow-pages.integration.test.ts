/**
 * Pages that take long. One that takes as long as a busy publisher may need is
 * waited for, whether its source is shown yet or not. One that takes longer than any
 * answer may is given up, which the status says, and holds no other source back.
 */

import { setTimeout as delay } from "node:timers/promises";
import { CONTROL_TIMEOUT_MS } from "@openconditions/federation";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runAdminCommand } from "../ops/admin.js";
import type { PeerPull } from "../peer-pull.js";
import { situationDraft } from "./ndw-fixtures.js";
import {
  EVENTS,
  FLOW,
  introduce,
  Network,
  poll,
  prepare,
  publishCatalogue,
  registry,
  type Service,
  start,
} from "./service-fixtures.integration.js";

const A = "a.example.org";
const B = "b.example.org";
/** Between two polls of a source here, and until its next check. */
const POLL_SEC = 120;

let ahead = 0;
let startAt = 0;
const clock = { now: () => new Date(startAt + ahead * 1000).toISOString() };
let net: Network;
let a: Service;
let b: Service;

beforeEach(async () => {
  net = new Network();
  startAt = Date.now();
  ahead = 0;
  const [pa, pb] = await Promise.all([prepare(A), prepare(B)]);
  a = await start(net, pa, [{ id: B, key: pb.key }], clock);
  const receive = [
    { source: EVENTS, coverage: { situation: "current" } },
    { source: FLOW, coverage: { feature: "current" } },
  ];
  b = await start(net, pb, [{ id: A, key: pa.key, over: { receive } }], clock);
  await publishCatalogue(a);
  await introduce(net, [a, b]);
}, 120_000);

afterEach(async () => {
  for (const service of [a, b]) await service.close();
});

const site = (local: string) => ({
  id: `oc:feature:${FLOW}:${local}`,
  class: "feature",
  kind: "measurement_site",
  type: "traffic",
  temporality: "static",
  lifecycle: "operational",
  details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
  location: {
    geometry: { type: "Point", coordinates: [5.1, 52.1] },
    extent: "point",
    geometryOrigin: "source",
    fuzziness: "exact",
  },
  provenance: {
    origin: "feed",
    sourceId: FLOW,
    sourceFormat: "datex2",
    accessMode: "bulk",
    recordId: local,
    attribution: { provider: "NDW", license: "CC0-1.0" },
    privacy: { class: "authoritative" },
  },
  freshness: { fetchedAt: clock.now() },
});

/** One poll of each source, whose record says which poll it was. */
async function publish(nth: number): Promise<void> {
  await poll(a, EVENTS, clock.now(), { situations: [situationDraft(`closure${nth}`)] });
  await poll(a, FLOW, clock.now(), { features: [site(`site${nth}`)] });
}

/** What the receiver shows, by the last part of its id. */
const shown = async () => {
  const rows = await b.sql<{ id: string }[]>`
    SELECT id FROM conditions.peer_records(${clock.now()}) ORDER BY id`;
  return rows.map((row) => row.id.split(":").at(-1));
};

const received = async () => {
  const lines: string[] = [];
  await runAdminCommand(["received"], {
    sql: b.sql,
    registry,
    instanceId: B,
    operator: "test",
    now: clock.now,
    out: (line) => lines.push(line),
  });
  return lines;
};

const known = () => [...b.peers.forExchange("all")][0] as never;

/** Lets the pull run as its service would for `sec` seconds. */
async function run(pull: PeerPull, sec: number): Promise<void> {
  const until = ahead + sec;
  while (ahead < until) {
    const wait = (await pull.round(known())) / 1000;
    ahead = Math.min(until, ahead + Math.max(wait, 0.05));
  }
}

/** Has every page of one source take `ms` to arrive, and counts how many were on their way. */
function slowed(pull: PeerPull, sourceId: string, ms: () => number) {
  const send = pull.deps.fetchImpl;
  const asked = { pages: 0 };
  pull.deps.fetchImpl = async (input, init) => {
    const answer = await send(input, init);
    if (String(input).endsWith("/peer/current")) {
      const { grant } = JSON.parse(String(init?.body)) as { grant: string };
      const [row] =
        await b.sql`SELECT source_id FROM conditions.peer_grant WHERE grant_id = ${grant}`;
      if (row?.["source_id"] === sourceId) {
        asked.pages += 1;
        await delay(ms(), undefined, { signal: init?.signal ?? undefined });
      }
    }
    return answer;
  };
  return asked;
}

it("waits for a page of a source it shows as long as for its first one", async () => {
  await publish(0);
  const pull = b.pull(A);
  const asked = slowed(pull, EVENTS, () => CONTROL_TIMEOUT_MS + 100);
  await run(pull, 20);
  expect(await shown()).toEqual(["site0", "closure0"]);
  for (const nth of [1, 2]) {
    await publish(nth);
    await run(pull, POLL_SEC);
    expect(await shown()).toEqual([`site${nth}`, `closure${nth}`]);
  }
  // Each was answered the first time.
  expect(asked.pages).toBeLessThanOrEqual(4);
  expect(b.log.filter((line) => line.startsWith("warn"))).toEqual([]);
}, 60_000);

it("has no check cut short the page of a source it shows", async () => {
  await publish(0);
  const pull = b.pull(A);
  let ms = 0;
  const asked = slowed(pull, EVENTS, () => ms);
  await run(pull, 20);
  ahead += POLL_SEC;
  await publish(1);
  ms = 2 * CONTROL_TIMEOUT_MS;
  const before = asked.pages;
  const reading = pull.round(known());
  while (asked.pages === before) await delay(10);
  // Meanwhile a check finds both sources changed again.
  ahead += POLL_SEC;
  await publish(2);
  await pull.controlRound(known(), true);
  await reading;
  expect(await shown()).toContain("closure2");
  expect(b.log.filter((line) => line.startsWith("warn"))).toEqual([]);
}, 60_000);

it("says which source is not read and why, and keeps the peer's others current", async () => {
  await publish(0);
  const pull = b.pull(A);
  let ms = 0;
  slowed(pull, EVENTS, () => ms);
  await run(pull, 20);
  pull.deps.answerTimeoutMs = CONTROL_TIMEOUT_MS + 300;
  ms = 60_000;
  const since = ahead;
  for (const nth of [1, 2, 3]) {
    await publish(nth);
    await run(pull, POLL_SEC);
    // The other source is read with every poll of it.
    expect(await shown()).toEqual([`site${nth}`, "closure0"]);
  }
  const failed = b.log.filter((line) => line.startsWith("warn"));
  // Given up ever more rarely: after 10, 20, 40, 80 and 160 seconds.
  expect(failed.length).toBeLessThanOrEqual(6);
  expect(failed[0]).toContain(EVENTS);
  expect(failed[0]).toContain("not answered in full within 2.3 s");
  const [events, flow] = await received();
  expect(events).toContain(`${EVENTS} from ${A}: current`);
  expect(events).toMatch(/changes not read since \S+Z: .*not answered in full within 2\.3 s/);
  const noted = Date.parse(/not read since (\S+Z)/.exec(events ?? "")?.[1] ?? "");
  expect(noted).toBeLessThan(startAt + (since + POLL_SEC) * 1000);
  expect(flow).not.toContain("not read since");

  // Answered again, it catches up, and the status says no more of it.
  ms = 0;
  await run(pull, 600);
  expect(await shown()).toEqual(["site3", "closure3"]);
  expect((await received())[0]).not.toContain("not read since");
}, 60_000);
