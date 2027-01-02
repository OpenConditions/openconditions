/**
 * A receiver that wants more of a peer than the peer serves in a minute: its
 * pages wait for the budget, and nothing else waits with them.
 */

import { setTimeout as delay } from "node:timers/promises";
import { listSituations, type QueryRunner } from "@openconditions/core";
import {
  blockPeer,
  CONTROL_TIMEOUT_MS,
  reconcileGrants,
  reserveDelivery,
  switchAuthority,
  unblockPeer,
} from "@openconditions/federation";
import { schemaVersions } from "@openconditions/model";
import {
  advanceInstanceRevision,
  eraseRecord,
  publishSources,
  tombstoneRecords,
} from "@openconditions/storage";
import { acceptSource, trustedClock } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disableExchange } from "../disable-exchange.js";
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
import { responseVerifier, signed } from "./signed-requests.js";

const A = "a.example.org";
const B = "b.example.org";
/** Walks of everything the publisher serves in a minute, and how many its peer wants. */
const WALKS = 3;
const WANTED = 11;
/** Until a source polled every two minutes is checked again, and a little. */
const CHECK_SEC = 130;

let ahead = 0;
let startAt: number | undefined;
const clock = { now: () => new Date((startAt ?? Date.now()) + ahead * 1000).toISOString() };
let net: Network;
let a: Service;
let b: Service;
/** What was asked of the publisher, and how it was answered. */
let asked: { path: string; status: number }[];

beforeEach(async () => {
  net = new Network();
  ahead = 0;
  startAt = undefined;
  asked = [];
  const [pa, pb] = await Promise.all([prepare(A), prepare(B)]);
  const policyForTier = () => ({ read: 100, walk: WALKS, control: 60 });
  a = await start(net, pa, [{ id: B, key: pb.key }], clock, { policyForTier });
  const receive = Array.from({ length: WANTED }, (_, i) => ({
    source: EVENTS,
    coverage: { situation: "current" },
    area: [3 - i / 10, 50, 8, 54],
  }));
  b = await start(net, pb, [{ id: A, key: pa.key, over: { receive } }], clock);
  await publishCatalogue(a);
  await introduce(net, [a, b]);
  await poll(a, EVENTS, clock.now(), {
    situations: [situationDraft("stays"), situationDraft("erased")],
  });
  net.tamper = async ({ path, status }) => {
    asked.push({ path, status });
    return undefined;
  };
}, 120_000);

afterEach(async () => {
  for (const service of [a, b]) await service.close();
});

const known = () => [...b.peers.forExchange("all")][0] as never;
const walked = async () => {
  const [row] = await b.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM conditions.peer_grant WHERE state = 'current'`;
  return row?.n ?? 0;
};
const holdsErased = async () =>
  (
    await b.sql`
      SELECT 1 FROM conditions.peer_record WHERE record_id LIKE '%:erased'`
  ).length > 0;

it("delivers and counts a signed withdrawal at the daily ceiling but holds a mixed grant answer", async () => {
  const path = "/peer/grants";
  const ask = async (...sources: string[]) => {
    const request = await signed(
      b.key,
      "POST",
      path,
      {
        type: "GrantsRequest",
        protocol: "0.4",
        origin: A,
        audience: B,
        selections: sources.map((source) => ({ source, coverage: { situation: "current" } })),
      },
      `https://${A}`,
    );
    const response = await a.app.inject({ method: "POST", url: path, ...request });
    if (response.statusCode === 200) {
      const verified = await responseVerifier(
        a.key,
        response,
      )({
        method: "POST",
        url: `https://${A}${path}`,
        headers: request.headers,
      });
      expect(verified.ok).toBe(true);
    }
    return response;
  };
  const bytes = async () => {
    const [row] = await a.sql<
      { bytes: number }[]
    >`SELECT bytes::float8 AS bytes FROM conditions.federation_egress`;
    return row!.bytes;
  };
  const granted = await ask(EVENTS);
  expect(granted.json().results).toMatchObject([{ granted: { generation: 1 } }]);
  const consumed = await bytes();
  await a.sql`INSERT INTO conditions.instance_state (revision, capacity)
    VALUES (0, jsonb_build_object('peerEgressPerDay', ${consumed}::bigint))
    ON CONFLICT (id) DO UPDATE SET capacity=excluded.capacity`;
  const spent = await ask(EVENTS);
  expect(spent.statusCode).toBe(429);
  expect(spent.headers["federation-reason"]).toBe("delivery-day-spent");
  expect(Number(spent.headers["retry-after"])).toBeGreaterThan(0);
  const mixed = await ask("nl-unknown", EVENTS);
  expect(mixed.statusCode).toBe(429);
  expect(mixed.headers["federation-reason"]).toBe("delivery-too-large");
  expect(await bytes()).toBe(consumed);
  await a.sql`UPDATE conditions.federation_egress SET day = day - interval '24 hours'`;
  expect((await ask("nl-unknown", EVENTS)).headers["federation-reason"]).toBe("delivery-too-large");
  expect((await ask(EVENTS)).statusCode).toBe(200);
  expect(await bytes()).toBe(consumed);
  await publishCatalogue(a, { [EVENTS]: { restricted: true } });
  const refused = await ask(EVENTS);
  expect(refused.statusCode).toBe(200);
  expect(refused.json().results).toMatchObject([{ refused: "not_published", withdrawnThrough: 1 }]);
  expect(await bytes()).toBe(consumed + refused.rawPayload.byteLength);
  const batch = await ask("nl-unknown", EVENTS);
  expect(batch.statusCode).toBe(200);
  expect(batch.json().results).toMatchObject([
    { refused: "unknown_source" },
    { refused: "not_published", withdrawnThrough: 1 },
  ]);
  expect(await bytes()).toBe(
    consumed + refused.rawPayload.byteLength + batch.rawPayload.byteLength,
  );
});

/** Lets the pull run as its service would for `sec` seconds, or until `done`. */
async function run(pull: PeerPull, sec: number, done: () => Promise<boolean>): Promise<number> {
  const from = ahead;
  while (!(await done())) {
    const wait = (await pull.round(known())) / 1000;
    if (ahead + wait - from > sec) throw new Error(`not done after ${sec} s`);
    ahead += wait;
  }
  return ahead - from;
}

/** What the receiver says of requests that failed. */
const failures = () => b.log.filter((line) => /^warn: (pull|control check) of/.test(line));

const erase = () =>
  publishSources(a.sql, [EVENTS], (publication) =>
    tombstoneRecords(
      publication,
      EVENTS,
      "situation",
      [situationDraft("erased").id as string],
      "rights_revoked",
      { registry, now: clock.now() },
    ),
  );

it.each([
  { limit: 20_000, spent: 0, message: "peer-egress" },
  { limit: 50_000, spent: 30_000, message: "midnight UTC" },
])(
  "keeps a smaller sibling and erasures moving with $spent of $limit bytes spent",
  async ({ limit, spent, message }) => {
    // Both have 20 kB left. Only the larger limit can carry this record tomorrow.
    startAt = Date.now();
    await poll(a, EVENTS, clock.now(), {
      situations: [
        situationDraft("large", { kind: "roadworks", headline: "x".repeat(32_000) }),
        situationDraft("stays"),
        situationDraft("erased"),
      ],
    });
    await a.sql`INSERT INTO conditions.instance_state (revision, capacity)
      VALUES (0, jsonb_build_object('peerEgressPerDay', ${limit}::bigint))
      ON CONFLICT (id) DO UPDATE SET capacity=excluded.capacity`;
    expect(await reserveDelivery(a.sql, spent)).toBe(true);
    await switchAuthority(b.sql, { sourceId: EVENTS, origin: A, by: "test", now: clock.now() });
    const wanted = ["roadworks", "incident"].map((kind) => ({
      selection: { source: EVENTS, coverage: { situation: "current" as const }, kinds: [kind] },
    }));
    const pull = b.pull(A, wanted);
    const pages = () => asked.filter((e) => e.path === "/peer/current").map((e) => e.status);
    const visible = () =>
      b.sql`SELECT id FROM conditions.peer_situations(${clock.now()}) ORDER BY id`;
    await pull.round(known());
    expect(pages()).toEqual([429, 200]);
    expect(await walked()).toBe(1);
    expect(await holdsErased()).toBe(true);
    const notice = b.log.find((line) => line.includes(message));
    expect(notice).toContain(EVENTS);
    expect(notice).toContain(A);
    expect(
      await b.sql`SELECT base, walk->>'page' AS page FROM conditions.peer_grant
        WHERE state = 'pending'`,
    ).toEqual([{ base: null, page: "1" }]);
    expect(await visible()).toEqual([]);

    // Even when every byte has been spent, resolve the erasure before resuming.
    await a.sql`UPDATE conditions.federation_egress SET bytes = ${limit}`;
    await erase();
    ahead += CHECK_SEC;
    await pull.controlRound(known());
    expect(await holdsErased()).toBe(false);
    expect(asked.some((e) => e.path === "/peer/controls" && e.status === 200)).toBe(true);
    expect(pages()).toEqual([429, 200]);
    expect(failures()).toEqual([]);

    await a.sql`UPDATE conditions.federation_egress SET day = day - interval '24 hours'`;
    if (spent === 0)
      await a.sql`UPDATE conditions.instance_state SET capacity = '{"peerEgressPerDay":50000}'`;
    await b.settle(A, b.pull(A, wanted));
    expect(await walked()).toBe(2);
    expect(await visible()).toEqual([
      { id: situationDraft("large").id },
      { id: situationDraft("stays").id },
    ]);
  },
);

it("gives a slow baseline its normal timeout while an urgent change cannot fit", async () => {
  const selection = { source: EVENTS, coverage: { situation: "current" as const } };
  await b.settle(A, b.pull(A, [{ selection }]));
  ahead += CHECK_SEC;
  await poll(a, EVENTS, clock.now(), {
    situations: [
      situationDraft("large", { kind: "roadworks", headline: "x".repeat(32_000) }),
      situationDraft("stays"),
    ],
  });
  await a.sql`INSERT INTO conditions.instance_state (revision, capacity)
    VALUES (0, '{"peerEgressPerDay":20000}')
    ON CONFLICT (id) DO UPDATE SET capacity=excluded.capacity`;
  const pull = b.pull(A, [{ selection }, { selection: { ...selection, kinds: ["incident"] } }]);
  const send = pull.deps.fetchImpl;
  let pages = 0;
  pull.deps.fetchImpl = async (input, init) => {
    if (String(input).endsWith("/peer/current") && ++pages === 2)
      await delay(CONTROL_TIMEOUT_MS + 100, undefined, { signal: init?.signal ?? undefined });
    return send(input, init);
  };
  asked.length = 0;
  await pull.round(known());
  expect(asked.filter((e) => e.path === "/peer/current").map((e) => e.status)).toEqual([429, 200]);
  expect(await walked()).toBe(2);
  expect(failures()).toEqual([]);
});

it("gives a slow baseline its normal timeout once an urgent change is read, whatever a check says meanwhile", async () => {
  const selection = { source: EVENTS, coverage: { situation: "events" as const } };
  await b.settle(A, b.pull(A, [{ selection }]));
  ahead += CHECK_SEC;
  await poll(a, EVENTS, clock.now(), { situations: [situationDraft("stays")] });
  const sibling = { source: EVENTS, coverage: { situation: "current" as const } };
  const pull = b.pull(A, [{ selection }, { selection: sibling }]);
  const { sql, fetchImpl } = pull.deps;
  const [before] = await b.sql`SELECT base FROM conditions.peer_grant WHERE state = 'current'`;
  let checked = false;
  // A check is answered between the landing of the urgent page and the end of its turn.
  pull.deps.controlSql = sql;
  pull.deps.sql = new Proxy(sql, {
    get: (target, name) =>
      name !== "unsafe"
        ? Reflect.get(target, name)
        : async (...query: Parameters<typeof sql.unsafe>) => {
            const rows = await sql.unsafe(...query);
            const landed = rows.some(
              (row) => row["state"] === "current" && row["base"] !== before?.base,
            );
            if (!checked && landed) {
              checked = true;
              ahead += CHECK_SEC;
              await pull.controlRound(known(), true);
            }
            return rows;
          },
  });
  let pages = 0;
  pull.deps.fetchImpl = async (input, init) => {
    if (String(input).endsWith("/peer/current") && ++pages === 2)
      await delay(CONTROL_TIMEOUT_MS + 100, undefined, { signal: init?.signal ?? undefined });
    return fetchImpl(input, init);
  };
  await pull.round(known());
  expect(checked).toBe(true);
  expect(failures()).toEqual([]);
  expect(await walked()).toBe(2);
});

it("is never refused, and learns of an erasure while most of its pages still wait", async () => {
  const pull = b.pull(A);
  await pull.round(known());
  expect(await walked()).toBe(WALKS);
  expect(await holdsErased()).toBe(true);
  await erase();
  // The next check comes with the source's next poll, and its erasures before the pages that wait.
  await run(pull, CHECK_SEC, async () => !(await holdsErased()));
  expect(await walked()).toBeLessThan(WANTED);
  await run(pull, 300, async () => (await walked()) === WANTED);
  expect(asked.filter((e) => e.status !== 200)).toEqual([]);
  expect(b.log.filter((line) => line.startsWith("warn"))).toEqual([]);
});

it("holds only its pages back when it is refused, for as long as it was asked to", async () => {
  await b.pull(A).round(known());
  // A new process does not know what the last one used of the minute.
  const pull = b.pull(A);
  asked.length = 0;
  const wait = (await pull.round(known())) / 1000;
  const refused = () => asked.filter((e) => e.status === 429);
  expect(refused()).toHaveLength(1);
  expect(wait).toBeGreaterThan(50);
  expect(wait).toBeLessThanOrEqual(62);
  expect(b.log.filter((line) => line.includes(`pull of ${A}`))).toEqual([]);

  await erase();
  ahead += wait;
  await run(pull, CHECK_SEC - wait, async () => !(await holdsErased()));
  await run(pull, 300, async () => (await walked()) === WANTED);
  expect(refused()).toHaveLength(1);
  expect(failures()).toEqual([]);
});

it("gives up what it wants no more in one request that arrives, and then only goes on checking", async () => {
  const selection = { source: EVENTS, coverage: { situation: "events" as const } };
  await b.settle(A, b.pull(A, [{ selection }]));
  const open = () => a.sql`SELECT 1 FROM conditions.federation_grant WHERE closed_at IS NULL`;
  const count = (path: string) => asked.filter((e) => e.path === path).length;
  const runFor = async (pull: PeerPull, sec: number) => {
    for (const until = ahead + sec; ahead < until; )
      ahead += Math.max(1, (await pull.round(known())) / 1000);
  };
  expect(await open()).toHaveLength(1);

  const pull = b.pull(A, []);
  const { fetchImpl } = pull.deps;
  let lost = 2;
  pull.deps.fetchImpl = async (input, init) => {
    if (String(input).endsWith("/peer/grants") && lost-- > 0) throw new TypeError("fetch failed");
    return fetchImpl(input, init);
  };
  asked.length = 0;
  await runFor(pull, 1800);
  expect(await open()).toEqual([]);
  expect(count("/peer/grants")).toBe(1);
  expect(count("/peer/checks")).toBeGreaterThan(5);

  // A process started later does not know that the peer was told.
  asked.length = 0;
  await runFor(b.pull(A, []), 1800);
  expect(count("/peer/grants")).toBe(1);
  expect(count("/peer/checks")).toBeGreaterThan(5);
});

it("leaves a peer alone for an hour at most, whatever it asks for", async () => {
  net.fetchFrom = () => async () =>
    new Response(null, { status: 429, headers: { "retry-after": "99999999" } });
  expect(await b.pull(A).round(known())).toBe(3_600_000);
});

it("retries a lost check and lands erasures while a current response is stalled", async () => {
  const pull = b.pull(A);
  await pull.round(known());
  expect(await holdsErased()).toBe(true);
  ahead += 63;
  const pause = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((ready) => {
      resolve = ready;
    });
    return { resolve, promise };
  };
  const stalled = pause();
  const release = pause();
  let checks = 0;
  net.tamper = async ({ path }) => {
    if (path === "/peer/checks" && ++checks === 1) throw new Error("first answer lost");
    if (path === "/peer/current") {
      stalled.resolve();
      await release.promise;
    }
    return undefined;
  };
  const data = pull.round(known());
  try {
    await Promise.race([
      stalled.promise,
      data.then(() => {
        throw new Error("no current request");
      }),
    ]);
    await erase();
    ahead += CHECK_SEC;
    await pull.controlRound(known());
    expect(checks).toBe(1);
    expect(await holdsErased()).toBe(true);
    ahead += 2;
    await pull.controlRound(known());
    expect(checks).toBe(2);
    expect(await holdsErased()).toBe(false);
  } finally {
    release.resolve();
    await data;
  }
});

it("retires stored peer grants when exchange is disabled, without another request", async () => {
  await b.pull(A).round(known());
  expect(await holdsErased()).toBe(true);
  const sent = asked.length;
  await disableExchange(b.sql, clock.now());
  expect(await walked()).toBe(0);
  expect(await holdsErased()).toBe(false);
  await disableExchange(a.sql, clock.now());
  expect(await a.sql`SELECT id FROM conditions.federation_grant WHERE closed_at IS NULL`).toEqual(
    [],
  );
  expect(await a.sql`SELECT id FROM conditions.federation_grant`).toHaveLength(WANTED);
  ahead += 61 * 86400;
  await disableExchange(a.sql, clock.now());
  expect(await a.sql`SELECT id FROM conditions.federation_grant`).toHaveLength(0);
  expect(asked).toHaveLength(sent);
});

it("releases a selection that cannot survive a single lost check", async () => {
  const at = clock.now();
  const expiresAt = new Date(Date.parse(at) + 145_000).toISOString();
  await poll(a, EVENTS, at, {
    situations: [{ ...situationDraft("tight"), freshness: { fetchedAt: at, expiresAt } }],
  });
  await b.pull(A).round(known());
  expect(await walked()).toBe(0);
  expect(
    await b.sql`SELECT ref FROM conditions.peer_grant WHERE state='closed' AND reason='too_late'`,
  ).toHaveLength(WALKS);
  expect(b.log.some((line) => line.includes("cannot survive one lost answer"))).toBe(true);
});

it("keeps a warning through ten just-missed polls and a lost reply, then lets it lapse", async () => {
  const started = Date.now();
  startAt = started;
  const pull = b.pull(A, [{ selection: { source: EVENTS, coverage: { situation: "current" } } }]);
  const reader: QueryRunner = {
    execute: async <T>(query: string, params: unknown[] = []) =>
      (await b.sql.unsafe(query, params as never[])) as unknown as T,
  };
  const warning = situationDraft("warning");
  const publish = async (index: number) => {
    // The upstream poll is on time. Publication finishes just after our check.
    const at = new Date(started + index * 120_000).toISOString();
    const expiresAt = new Date(Date.parse(at) + 180_000).toISOString();
    await poll(a, EVENTS, at, {
      situations: [{ ...warning, freshness: { fetchedAt: at, expiresAt } }],
    });
    return expiresAt;
  };
  const visible = async (until?: string) => {
    const rows = await b.sql`SELECT expires_at FROM conditions.peer_situations(${clock.now()})`;
    expect(rows).toEqual(until ? [{ expires_at: new Date(until) }] : []);
    const { records } = await listSituations(reader, {
      scope: "public",
      at: new Date(clock.now()),
      limit: 10,
    });
    expect(records.map((r) => r["id"])).toEqual(until ? [warning.id] : []);
    if (until) expect(records[0]?.["freshness"]).toMatchObject({ expiresAt: until });
  };
  let until = await publish(0);
  let wait = await pull.round(known());
  expect(wait).toBe(123_000);
  await visible(until);
  for (let i = 1; i < 10; i++) {
    pull.deps.random = () => (i % 3) / 2;
    ahead += wait / 1000;
    const retry = await pull.round(known());
    await visible(until);
    expect(retry).toBeGreaterThanOrEqual(8000);
    expect(retry).toBeLessThanOrEqual(10_000);
    ahead++;
    const next = await publish(i);
    ahead += retry / 1000 - 1;
    if (i === 5) {
      net.tamper = async ({ path }) => {
        if (path === "/peer/checks") throw new Error("reply lost");
        return undefined;
      };
      const afterLoss = await pull.round(known());
      expect(afterLoss).toBe(2000);
      await visible(until);
      ahead += afterLoss / 1000;
      net.tamper = undefined;
    }
    wait = await pull.round(known());
    until = next;
    await visible(until);
  }
  ahead = (Date.parse(until) - started) / 1000 - 1;
  await visible(until);
  ahead++;
  await visible();
  // The silent source is still checked, and its next poll alone brings the warning back.
  net.seen.length = 0;
  wait = await pull.round(known());
  await visible();
  until = await publish(ahead / 120);
  ahead += wait / 1000;
  await pull.round(known());
  await visible(until);
  expect(net.take(B, A, "/peer/grants")).toEqual([]);
});

describe("a reader that missed a renewal", () => {
  const wanted = [{ selection: { source: EVENTS, coverage: { situation: "events" as const } } }];
  type Draft = ReturnType<typeof situationDraft>;
  const at = (sec: number) => new Date(startAt! + sec * 1000).toISOString();
  /** One warning that needs each poll within a minute, among records that do not. */
  const publish = (sec: number, others: Draft[], until = sec + 180) =>
    poll(a, EVENTS, at(sec), {
      situations: [
        { ...situationDraft("warning"), freshness: { fetchedAt: at(sec), expiresAt: at(until) } },
        ...others,
      ],
    });
  /** What is shown, each until when. */
  const shown = async () => {
    const rows = await b.sql<{ name: string; expires_at: Date }[]>`
      SELECT split_part(id, ':', 4) AS name, expires_at
        FROM conditions.peer_situations(${clock.now()})`;
    return Object.fromEntries(rows.map((row) => [row.name, row.expires_at.toISOString()]));
  };
  const grants = () => b.sql`SELECT state, reason, generation, baseline FROM conditions.peer_grant`;
  const count = (path: string) => asked.filter((e) => e.path === path).length;
  const history = async (name: string) =>
    (
      await b.sql`SELECT operation FROM conditions.peer_events(${clock.now()})
        WHERE record_id = ${situationDraft(name).id} ORDER BY version, ordinal`
    ).map((row) => row["operation"]);

  beforeEach(() => {
    startAt = Date.now();
  });

  it.each([146, 181])("takes up the next one after a restart at %i", async (restart) => {
    await publish(0, [situationDraft("lasting"), situationDraft("closed")]);
    await b.settle(A, b.pull(A, wanted));
    const before = await grants();
    await publish(120, [situationDraft("lasting", { headline: "changed" })]);
    ahead = restart;
    expect(await shown()).toEqual({
      closed: at(3600),
      lasting: at(3600),
      ...(restart < 180 ? { warning: at(180) } : {}),
    });
    asked.length = 0;
    expect(await b.pull(A, wanted).round(known())).toBe((243 - restart) * 1000);
    expect(await shown()).toEqual({ lasting: at(3720), warning: at(300) });
    expect(await history("closed")).toEqual(["create", "delete"]);
    expect([count("/peer/grants"), count("/peer/current")]).toEqual([1, 1]);
    expect(await grants()).toEqual(before);
  });

  it("keeps the other records while the source is late, and checks until it answers", async () => {
    const lasting = situationDraft("lasting");
    await publish(0, [lasting]);
    const pull = b.pull(A, wanted);
    ahead += (await pull.round(known())) / 1000;
    expect(ahead).toBe(123);
    asked.length = 0;
    const turns: number[] = [];
    // The poll due at 120 comes at 205.
    while (ahead < 205) {
      turns.push(ahead);
      const wait = (await pull.round(known())) / 1000;
      expect(await shown(), `${ahead} s`).toEqual({
        lasting: at(3600),
        ...(ahead < 180 ? { warning: at(180) } : {}),
      });
      ahead += wait;
    }
    expect(turns).toEqual([123, 131, 139, 147, 155, 163, 171, 179, 187]);
    expect(asked.map((e) => e.path)).toEqual(turns.map(() => "/peer/checks"));
    await publish(205, [lasting]);
    await pull.round(known());
    expect(await shown()).toEqual({ lasting: at(3805), warning: at(385) });
    expect(count("/peer/grants")).toBe(0);
  });

  it("goes on with a longer repair after a lost page and another restart", async () => {
    const many = (round: number) =>
      Array.from({ length: 15 }, (_, i) =>
        situationDraft(`busy${i}`, { headline: `${round} ${"x".repeat(65_000)}` }),
      );
    await publish(0, many(0));
    await b.settle(A, b.pull(A, wanted));
    await publish(120, many(1));
    ahead = 146;
    const pages: number[] = [];
    net.tamper = async ({ path, body }) => {
      if (path !== "/peer/current") return undefined;
      pages.push(JSON.parse(body).page);
      if (pages.length === 2) throw new Error("connection lost");
      return undefined;
    };
    await b.pull(A, wanted).round(known());
    expect(await walked()).toBe(1);
    ahead = 160;
    await b.settle(A, b.pull(A, wanted));
    expect(pages).toEqual([1, 2, 2]);
    expect(Object.keys(await shown())).toHaveLength(16);
    expect(await shown()).toMatchObject({ busy14: at(3720), warning: at(300) });
  });

  it("loses only the record that even a poll on time renews too late", async () => {
    await publish(0, [situationDraft("lasting")]);
    await b.settle(A, b.pull(A, wanted));
    await publish(120, [situationDraft("lasting")], 265);
    ahead = 146;
    const pull = b.pull(A, wanted);
    asked.length = 0;
    await pull.round(known());
    expect(await shown()).toEqual({ lasting: at(3720), warning: at(265) });
    ahead = 266;
    await pull.round(known());
    expect(await shown()).toEqual({ lasting: at(3720) });
    await publish(270, [situationDraft("lasting")], 450);
    // Nothing ends soon any more, so an overdue poll is asked about every half minute.
    ahead = 296;
    await b.settle(A, pull);
    expect(await shown()).toEqual({ lasting: at(3870), warning: at(450) });
    expect(count("/peer/grants")).toBe(1);
    expect(await grants()).toMatchObject([{ state: "current", generation: 1 }]);
  });

  it.each([3570, 3900])(
    "misses no more of a feed that was silent until %i than its publisher's own readers",
    async (back) => {
      const both = [situationDraft("one"), situationDraft("two")];
      const publisherShows = async () =>
        (
          await a.sql`
            SELECT 1 FROM conditions.source_evidence e JOIN conditions.situation s ON s.source_id = e.source
             WHERE e.source = ${EVENTS} AND e.records_until > ${clock.now()} AND s.tombstoned_at IS NULL`
        ).length;
      await poll(a, EVENTS, at(0), { situations: both });
      const pull = b.pull(A, wanted);
      await b.settle(A, pull);
      asked.length = 0;
      let next = 0;
      let missed = 0;
      for (let published = false; ahead < back + 300; ahead += 5) {
        if (!published && ahead >= back) {
          published = true;
          await poll(a, EVENTS, at(back), { situations: both });
        }
        if (ahead >= next) next = ahead + (await pull.round(known())) / 1000;
        const shows = Object.keys(await shown()).length;
        if ((await publisherShows()) > shows) missed += 5;
        else expect(shows, `${ahead} s`).toBe(await publisherShows());
      }
      // A source polled every two minutes is asked twice a minute while its poll is overdue.
      expect(missed).toBeLessThanOrEqual(35);
      expect(count("/peer/grants")).toBe(0);
      expect(await grants()).toMatchObject([{ state: "current", generation: 1 }]);
    },
  );
});

describe("without an answer to its checks", () => {
  const wanted = [{ selection: { source: EVENTS, coverage: { situation: "current" as const } } }];
  /** What a reader sees at the simulated time, whichever process is still running. */
  let tell: Awaited<ReturnType<typeof trustedClock>>;
  const visible = async () => {
    await tell(clock.now());
    return (await b.sql`SELECT id FROM conditions.peer_situations(${clock.now()})`).length;
  };
  const standing = () => b.sql`SELECT state, reason, generation FROM conditions.peer_grant`;
  const KEPT = [{ state: "current", reason: null, generation: 1 }];
  const answered = async ({ path, status }: { path: string; status: number }) => {
    asked.push({ path, status });
    return undefined;
  };

  beforeEach(async () => {
    startAt = Date.now();
    tell = await trustedClock(b.sql);
    // Polled once a day, so that only the silence between the two can hide it.
    await a.sql`UPDATE conditions.source SET cadence_sec = 86400 WHERE id = ${EVENTS}`;
    await a.sql`
      UPDATE conditions.source_endpoint SET cadence_sec = 86400,
             readings_until = CASE WHEN readings_until IS NOT NULL THEN accepted_at + interval '2 days' END,
             offers_until = CASE WHEN offers_until IS NOT NULL THEN accepted_at + interval '2 days' END,
             records_until = CASE WHEN records_until IS NOT NULL THEN accepted_at + interval '2 days' END
       WHERE source_id = ${EVENTS}`;
    await b.settle(A, b.pull(A, wanted));
  });

  it.each([
    { process: "kept running", restarts: [] },
    { process: "restarted before the outage", restarts: [0] },
    { process: "restarted during it", restarts: [0, 1800] },
  ])("shows a selection for an hour after the last one, its process $process", async (run) => {
    let pull = b.pull(A, wanted);
    await b.settle(A, pull);
    const checked = ahead;
    net.tamper = async () => {
      throw new Error("connection refused");
    };
    const restarts = [...run.restarts];
    while (ahead < checked + 3600) {
      if (ahead - checked >= (restarts[0] ?? Infinity)) {
        restarts.shift();
        pull = b.pull(A, wanted);
      }
      expect(await visible(), `${ahead - checked} s`).toBe(2);
      ahead += Math.max(1, (await pull.round(known())) / 1000);
    }
    expect(restarts).toEqual([]);
    ahead = Math.max(ahead, checked + 3601);
    expect(await visible()).toBe(0);
    expect(await standing()).toEqual(KEPT);

    // The first answer brings all of it back: nothing changed, so nothing is read again.
    net.tamper = answered;
    asked.length = 0;
    ahead += 60;
    await pull.round(known());
    expect(await visible()).toBe(2);
    expect(asked.map((e) => e.path)).toContain("/peer/checks");
    expect(asked.map((e) => e.path)).not.toContain("/peer/current");
  });

  it("tells a reader that its records hold no longer than that hour", async () => {
    const [grant] = await b.sql<{ shown: Date }[]>`
      SELECT shown_until AS shown FROM conditions.peer_grant`;
    const silentAfter = grant!.shown.toISOString();
    expect(Date.parse(silentAfter) - Date.parse(clock.now())).toBeLessThanOrEqual(3_600_000);
    const rows = await b.sql<{ until: Date; record: { freshness: { expiresAt: string } } }[]>`
      SELECT expires_at AS until, record FROM conditions.peer_situations(${clock.now()})`;
    expect(rows.map((r) => [r.until.toISOString(), r.record.freshness.expiresAt])).toEqual([
      [silentAfter, silentAfter],
      [silentAfter, silentAfter],
    ]);
  });

  it("reads only what changed after an outage, and shows nothing that was erased during it", async () => {
    ahead += 4000;
    expect(await visible()).toBe(0);
    await erase();
    net.tamper = async (exchanged) => {
      if (exchanged.path === "/peer/controls") throw new Error("connection lost");
      return answered(exchanged);
    };
    const pull = b.pull(A, wanted);
    asked.length = 0;
    net.seen.length = 0;
    await pull.round(known());
    // The check announces an erasure that could not be read yet.
    expect(asked.map((e) => e.path)).toContain("/peer/checks");
    expect(await visible()).toBe(0);
    net.tamper = answered;
    ahead += 10;
    await b.settle(A, pull);
    expect(await visible()).toBe(1);
    expect(await holdsErased()).toBe(false);
    const pages = net.seen.filter((e) => e.path === "/peer/current");
    expect(pages.map((e) => JSON.parse(e.body).baseVersion)).not.toContain(null);
  });

  it("hides by itself when the process is gone, with what was erased meanwhile", async () => {
    await erase();
    ahead += 3590;
    expect(await visible()).toBe(2);
    ahead += 20;
    expect(await visible()).toBe(0);
  });

  it.each([
    { status: 503, retry: "10" },
    { status: 429, retry: "600" },
  ])("waits out a $status for $retry seconds and keeps what it holds", async (paced) => {
    const pull = b.pull(A, wanted);
    await b.settle(A, pull);
    // A source polled daily is asked about every four minutes.
    ahead += 240;
    let calls = 0;
    pull.deps.controlFetch = async () => {
      calls++;
      return new Response(null, {
        status: paced.status,
        headers: { "retry-after": paced.retry },
      });
    };
    await pull.controlRound(known());
    ahead += Number(paced.retry) - 1;
    await pull.controlRound(known());
    expect(calls).toBe(1);
    expect(await visible()).toBe(2);
    ahead += 1;
    await pull.controlRound(known());
    expect(calls).toBe(2);
  });

  it("asks again for one lost check of a quiet source and hides nothing", async () => {
    const pull = b.pull(A, wanted);
    await b.settle(A, pull);
    const wait = (await pull.round(known())) / 1000;
    expect(wait).toBeGreaterThan(200);
    ahead += wait;
    net.seen.length = 0;
    net.tamper = async () => {
      net.tamper = undefined;
      throw new Error("connection refused");
    };
    const retry = (await pull.round(known())) / 1000;
    expect(retry).toBeLessThanOrEqual(2);
    expect(await visible()).toBe(2);
    ahead += retry;
    await pull.round(known());
    expect(await visible()).toBe(2);
    expect(await standing()).toEqual(KEPT);
    expect(net.take(B, A, "/peer/grants")).toEqual([]);
  });
});

it("keeps retained events hidden through a short controls retry and a restart while a sibling lands", async () => {
  const history = { selection: { source: EVENTS, coverage: { situation: "events" as const } } };
  const visible = () =>
    b.sql`SELECT record_id FROM conditions.peer_events(${clock.now()}) ORDER BY record_id`;
  await b.settle(A, b.pull(A, [history]));
  expect(await visible()).toHaveLength(2);
  await b.settle(A, b.pull(A, []));
  await erase();
  const sibling = situationDraft("other");
  await poll(a, FLOW, clock.now(), {
    situations: [
      {
        ...sibling,
        id: `oc:situation:${FLOW}:other`,
        provenance: { ...sibling.provenance, sourceId: FLOW },
      },
    ],
  });
  const wanted = [
    history,
    { selection: { source: FLOW, coverage: { situation: "current" as const } } },
  ];
  const blocked = () => {
    const pull = b.pull(A, wanted);
    pull.deps.controlFetch = async (input, init) =>
      String(input).endsWith("/peer/controls")
        ? new Response(null, { status: 503, headers: { "retry-after": "10" } })
        : pull.deps.fetchImpl(input, init);
    return pull;
  };
  for (const pull of [blocked(), blocked()]) {
    const wait = await pull.round(known());
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(10_000);
    expect(await visible()).toEqual([]);
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_event WHERE record_id LIKE '%:erased'`,
    ).toHaveLength(1);
    expect(await b.sql`SELECT source_id FROM conditions.peer_situations(${clock.now()})`).toEqual([
      { source_id: FLOW },
    ]);
    ahead += 11;
  }
  await b.settle(A, b.pull(A, wanted));
  expect(await visible()).toEqual([{ record_id: situationDraft("stays").id }]);
  expect(await b.sql`SELECT 1 FROM conditions.peer_event WHERE record_id LIKE '%:erased'`).toEqual(
    [],
  );
});

it("asks once for each selection what was erased, though the first answer hides them all", async () => {
  const gone = situationDraft("erased");
  const works = {
    ...situationDraft("works", { kind: "roadworks" }),
    relations: [{ relation: "related", ref: { class: "situation", id: gone.id } }],
  };
  await poll(a, EVENTS, clock.now(), { situations: [gone, works] });
  const roadworks = {
    source: EVENTS,
    coverage: { situation: "current" as const },
    kinds: ["roadworks"],
  };
  const pull = b.pull(A, [
    { selection: roadworks },
    { selection: { ...roadworks, area: [3, 50, 8, 54] as [number, number, number, number] } },
  ]);
  await b.settle(A, pull);
  const shown = async () =>
    (await b.sql`SELECT record FROM conditions.peer_situations(${clock.now()})`).map(
      ({ record }) => [record.id, record.relations],
    );
  expect(await shown()).toEqual([[works.id, works.relations]]);
  asked.length = 0;
  // Neither selection has the record that was erased, and both have one that named it.
  await eraseRecord(
    a.sql,
    { class: "situation", id: gone.id as string },
    { registry, instanceId: A, now: clock.now() },
  );
  ahead += CHECK_SEC;
  await b.settle(A, pull);
  expect(asked.filter((e) => e.path === "/peer/controls")).toHaveLength(2);
  expect(await shown()).toEqual([[works.id, undefined]]);
  expect((await b.sql`SELECT state FROM conditions.peer_grant`).map((g) => g["state"])).toEqual([
    "current",
    "current",
  ]);
});

it("checks existing grants and lands changes even when renewal fails", async () => {
  const wanted = [{ selection: { source: EVENTS, coverage: { situation: "current" as const } } }];
  await b.pull(A, wanted).round(known());
  ahead += 130;
  await poll(a, EVENTS, clock.now(), { situations: [situationDraft("after-failure")] });
  let renewals = 0;
  net.tamper = async ({ path }) => {
    if (path === "/peer/grants") {
      renewals++;
      throw new Error("renewal answer lost");
    }
    return undefined;
  };
  const pull = b.pull(A, wanted);
  const wait = await pull.round(known());
  expect(renewals).toBe(1);
  expect(wait).toBeGreaterThan(0);
  expect(wait).toBeLessThanOrEqual(10_000);
  expect(
    await b.sql`SELECT id FROM conditions.peer_situations(${clock.now()}) WHERE id LIKE '%:after-failure'`,
  ).toHaveLength(1);
});

it("retries an unpublished selection without reopening a refused product", async () => {
  await publishCatalogue(a, { [FLOW]: { restricted: true } });
  const pull = b.pull(A, [
    { selection: { source: EVENTS, coverage: { feature: "events" } } },
    { selection: { source: FLOW, coverage: { situation: "current" } } },
  ]);
  const send = pull.deps.fetchImpl;
  const counts: number[] = [];
  pull.deps.fetchImpl = (input, init) => {
    if (String(input).endsWith("/peer/grants"))
      counts.push(JSON.parse(String(init?.body)).selections.length);
    return send(input, init);
  };
  await pull.round(known());
  ahead += 61;
  await pull.round(known());
  expect(counts).toEqual([2, 1]);
});

it("names what it holds in every request for grants, whatever became of the last answer", async () => {
  const sibling = situationDraft("other");
  const publishOther = () =>
    poll(a, FLOW, clock.now(), {
      situations: [
        {
          ...sibling,
          id: `oc:situation:${FLOW}:other`,
          provenance: { ...sibling.provenance, sourceId: FLOW },
        },
      ],
    });
  await publishOther();
  const both = [EVENTS, FLOW].map((source) => ({
    selection: { source, coverage: { situation: "current" as const } },
  }));
  await b.settle(A, b.pull(A, both));
  const sources = async () =>
    (
      await b.sql`SELECT DISTINCT source_id FROM conditions.peer_situations(${clock.now()}) ORDER BY 1`
    ).map((row) => row["source_id"]);
  expect(await sources()).toEqual([EVENTS, FLOW]);
  // While the service was away the rights to one of them changed. As it asks again, something
  // else is restricted here: an erasure, or a source of another peer that is claimed.
  await a.sql`UPDATE conditions.source SET license = 'CC-BY-4.0' WHERE id = ${FLOW}`;
  const pull = b.pull(A, both);
  const send = pull.deps.fetchImpl;
  const named: number[] = [];
  pull.deps.fetchImpl = async (input, init) => {
    const answer = await send(input, init);
    if (String(input).endsWith("/peer/grants")) {
      named.push(JSON.parse(String(init?.body)).selections.length);
      await b.sql.begin((tx) => advanceInstanceRevision(tx, { restricts: true }));
    }
    return answer;
  };
  await pull.round(known());
  expect(await sources()).toContain(EVENTS);
  await b.settle(A, pull);
  expect(named.every((n) => n === 2)).toBe(true);
  expect(await sources()).toEqual([EVENTS, FLOW]);
  // The one that did not change was neither asked for anew nor read again.
  expect(
    await a.sql`SELECT source_id, generation FROM conditions.federation_grant ORDER BY 1`,
  ).toEqual([
    { source_id: EVENTS, generation: 1 },
    { source_id: FLOW, generation: 2 },
  ]);
});

it.each(["/peer/checks", "/peer/current", "/peer/events"])(
  "has the peer ask again, and hide nothing else, when a record is erased while %s is answered",
  async (path) => {
    const wanted = [{ selection: { source: EVENTS, coverage: { situation: "events" as const } } }];
    const pull = await b.settle(A, b.pull(A, wanted));
    const visible = async () =>
      (
        await b.sql<{ id: string }[]>`
          SELECT id FROM conditions.peer_situations(${clock.now()}) ORDER BY id`
      ).map((row) => row.id.split(":").at(-1));
    expect(await visible()).toEqual(["erased", "stays"]);
    ahead += CHECK_SEC;
    await poll(a, EVENTS, clock.now(), {
      situations: ["stays", "erased", "new"].map((name) => situationDraft(name)),
    });
    // The erasure commits between the snapshot an answer is made from and its signature.
    const begin = a.sql.begin;
    let armed = false;
    a.sql.begin = (async (...args: unknown[]) => {
      const made = await (begin as (...args: unknown[]) => Promise<unknown>).apply(a.sql, args);
      if (armed && String(args[0]).includes("read only")) {
        armed = false;
        await eraseRecord(
          a.sql,
          { class: "situation", id: situationDraft("erased").id },
          { registry, instanceId: A, now: clock.now() },
        );
      }
      return made;
    }) as typeof begin;
    const send = pull.deps.fetchImpl;
    let first = true;
    pull.deps.fetchImpl = async (input, init) => {
      if (first && String(input).endsWith(path)) {
        first = false;
        armed = true;
      }
      return send(input, init);
    };
    asked.length = 0;
    net.seen.length = 0;
    await pull.round(known());
    a.sql.begin = begin;
    expect(asked.filter((e) => e.path === path)[0]).toEqual({ path, status: 503 });
    expect(await visible()).toContain("stays");
    // The next check tells of it, as of any erasure.
    ahead += CHECK_SEC;
    await b.settle(A, pull);
    expect(await visible()).toEqual(["new", "stays"]);
    // Nothing was asked for anew, and only what changed was read.
    expect(asked.some((e) => e.path === "/peer/grants")).toBe(false);
    expect(net.seen.some(({ body }) => body.includes('"baseVersion":null'))).toBe(false);
  },
);

it("takes over nothing while the instance is held, and asks for all of it again", async () => {
  const both = [{ selection: { source: EVENTS, coverage: { situation: "current" as const } } }];
  const pull = b.pull(A, both);
  const send = pull.deps.fetchImpl;
  let held = true;
  pull.deps.fetchImpl = async (input, init) => {
    const answer = await send(input, init);
    if (held && String(input).endsWith("/peer/grants"))
      await blockPeer(b.sql, { peerId: A, createdBy: "test", now: clock.now() });
    return answer;
  };
  await pull.round(known());
  expect(await b.sql`SELECT 1 FROM conditions.peer_grant`).toEqual([]);
  held = false;
  await unblockPeer(b.sql, A);
  ahead += 61;
  await b.settle(A, pull);
  expect(await walked()).toBe(1);
});

it("shows a source without the kind it does not run, and reads it no more often for that", async () => {
  const wanted = [{ selection: { source: EVENTS, coverage: { situation: "current" as const } } }];
  await b.sql`
    UPDATE conditions.federation_peer_capabilities SET schema_versions = ARRAY(
      SELECT CASE WHEN v LIKE 'situation/roadworks@%' THEN 'situation/roadworks@9.0' ELSE v END
        FROM unnest(schema_versions) v)`;
  const publish = () =>
    poll(a, EVENTS, clock.now(), {
      situations: [
        situationDraft("stays"),
        situationDraft("erased"),
        situationDraft("works", { kind: "roadworks" }),
      ],
    });
  startAt = Date.now();
  await publish();
  const pull = b.pull(A, wanted);
  await b.settle(A, pull);
  const names = async () =>
    (
      await b.sql`SELECT split_part(id, ':', 4) AS name FROM conditions.peer_situations(${clock.now()})
      ORDER BY 1`
    ).map((row) => row["name"]);
  expect(await names()).toEqual(["erased", "stays"]);
  const received: string[] = [];
  await runAdminCommand(["received"], {
    sql: b.sql,
    registry,
    instanceId: B,
    operator: "test",
    now: clock.now,
    out: (line) => received.push(line),
  });
  expect(received[0]).toMatch(/: current, 2 records, .*, 1 not taken/);
  expect(b.log.filter((line) => line.includes("left out"))).toEqual([
    expect.stringMatching(/works: the peer does not run situation\/roadworks@/),
  ]);
  asked.length = 0;
  for (let polled = 0; ahead < 1200; ) {
    if (ahead >= polled + 120) {
      polled += 120;
      await publish();
    }
    ahead += Math.max(1, (await pull.round(known())) / 1000);
    expect(await names()).toEqual(["erased", "stays"]);
  }
  // Nothing of it changed in ten polls, so no page was asked for.
  expect(asked.filter((e) => e.path === "/peer/current")).toEqual([]);
  expect(b.log.filter((line) => line.includes("left out"))).toHaveLength(1);
  // Started again with what it lacked, the service reads the source whole once.
  await b.sql`UPDATE conditions.federation_peer_capabilities SET schema_versions = ${schemaVersions(registry)}`;
  for (const pages of [1, 0]) {
    asked.length = 0;
    await b.settle(A, b.pull(A, wanted));
    expect(await names()).toEqual(["erased", "stays", "works"]);
    expect(asked.filter((e) => e.path === "/peer/current")).toHaveLength(pages);
  }
});

it("leaves a publisher that sends another source's record alone for ever longer, and keeps what it holds", async () => {
  const wanted = [{ selection: { source: EVENTS, coverage: { situation: "current" as const } } }];
  startAt = Date.now();
  await poll(a, EVENTS, clock.now(), {
    situations: [situationDraft("stays"), situationDraft("erased")],
  });
  const pull = b.pull(A, wanted);
  await b.settle(A, pull);
  const shown = async () =>
    (await b.sql`SELECT 1 FROM conditions.peer_situations(${clock.now()})`).length;
  expect(await shown()).toBe(2);
  ahead = 60;
  await poll(a, EVENTS, clock.now(), {
    situations: [situationDraft("stays", { headline: "changed" }), situationDraft("erased")],
  });
  await a.sql`
    UPDATE conditions.situation SET record = jsonb_set(record, '{id}', '"oc:situation:nl-other:stays"')
     WHERE id LIKE '%:stays'`;
  const at: number[] = [];
  net.tamper = async ({ path }) => {
    if (path === "/peer/current") at.push(ahead);
    return undefined;
  };
  while (ahead < 1800) {
    ahead += Math.max(1, (await pull.round(known())) / 1000);
    expect(await shown()).toBe(2);
  }
  expect(at.length).toBeGreaterThan(3);
  expect(at.length).toBeLessThan(10);
  const waits = at.slice(1).map((t, i) => t - at[i]!);
  expect([...waits].sort((x, y) => x - y)).toEqual(waits);
  expect(b.log.some((line) => line.includes("is not one of"))).toBe(true);
});

it.each([
  {
    refused: "another name of the source",
    over: { source: FLOW, coverage: { situation: "current" } },
  },
  { refused: "a product of the source", over: { source: EVENTS, coverage: { feature: "events" } } },
] as const)("finishes a switch of origin once $refused is no longer wanted", async ({ over }) => {
  await publishCatalogue(a, { [FLOW]: { restricted: true } });
  const choice = { sourceId: EVENTS, aliases: [FLOW], origin: A, by: "test" };
  await switchAuthority(b.sql, { ...choice, now: clock.now() });
  const kept = { selection: { source: EVENTS, coverage: { situation: "current" as const } } };
  const both = [kept, { selection: over }];
  const reader: QueryRunner = {
    execute: async <T>(query: string, params: unknown[] = []) =>
      (await b.sql.unsafe(query, params as never[])) as unknown as T,
  };
  const names = async () =>
    (
      await listSituations(reader, { scope: "public", at: new Date(clock.now()), limit: 10 })
    ).records.map((record) => record["id"]);
  const switched = async () =>
    (
      await b.sql`SELECT shown_origin IS NOT NULL AND shown_generation = generation AS shown
        FROM conditions.source_authority ORDER BY source_id`
    ).map((row) => row["shown"]);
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
    return lines.join("\n");
  };
  // The source goes on being polled and never has anything new.
  const confirm = async () => {
    ahead += CHECK_SEC;
    await acceptSource(a.sql, EVENTS, clock.now());
  };
  const pull = b.pull(A, both);
  await b.settle(A, pull);
  asked.length = 0;
  for (let i = 0; i < 3; i++) {
    await confirm();
    await b.settle(A, pull);
    expect(await switched()).toEqual([false, false]);
  }
  expect(await names()).toEqual([]);
  expect(await received()).toContain("awaits 1 required grants before handover");

  await reconcileGrants(b.sql, new Map([[A, [kept]]]), [A], clock.now());
  await confirm();
  await b.settle(A, b.pull(A, [kept]));
  expect(await switched()).toEqual([true, true]);
  expect(await names()).toEqual(["erased", "stays"].map((name) => situationDraft(name).id));
  expect(await received()).not.toMatch(/waiting|awaits/);
  expect(asked.filter((e) => e.path === "/peer/current")).toEqual([]);
});

it("services a sibling, history and grant retries while an urgent walk keeps overlapping", async () => {
  startAt = Date.now();
  await publishCatalogue(a, { [FLOW]: { restricted: true } });
  const active = { selection: { source: EVENTS, coverage: { situation: "events" as const } } };
  await b.settle(A, b.pull(A, [active]));
  const [held] = await b.sql`SELECT grant_id, event_version FROM conditions.peer_grant`;
  const publish = async (round: number) => {
    const situations = Array.from({ length: 15 }, (_, i) =>
      situationDraft(`busy${i}`, { headline: `${round} ${"x".repeat(65_000)}` }),
    );
    await poll(a, EVENTS, clock.now(), { situations });
  };
  await publish(0);
  const pull = b.pull(A, [
    active,
    { selection: { source: EVENTS, coverage: { situation: "current" }, kinds: ["incident"] } },
    { selection: { source: FLOW, coverage: { situation: "current" } } },
  ]);
  let changes = 0;
  const turns: string[] = [];
  const progress: { base: number; history: number; current: number }[] = [];
  net.tamper = async ({ path, body }) => {
    if (path === "/peer/grants") turns.push("grants");
    if (path === "/peer/events") turns.push("history");
    if (path !== "/peer/current") return undefined;
    const page = JSON.parse(body);
    if (page.grant !== held?.["grant_id"]) turns.push("sibling");
    else {
      turns.push("urgent");
      if (page.page === 1 && changes < 3) {
        const [before] = await b.sql`SELECT base_version, event_version FROM conditions.peer_grant
          WHERE grant_id = ${held?.["grant_id"]}`;
        progress.push({
          base: Number(before?.["base_version"]),
          history: Number(before?.["event_version"]),
          current: await walked(),
        });
        // Change rows behind each scan. The first turn also makes a grant retry due.
        ahead += changes === 0 ? 61 : 1;
        await publish(++changes);
      }
    }
    return undefined;
  };
  await b.settle(A, pull);
  expect(changes).toBe(3);
  expect(progress[1]!.base).toBeGreaterThan(progress[0]!.base);
  expect(progress[2]!.base).toBeGreaterThan(progress[1]!.base);
  expect(progress[2]!.history).toBeGreaterThan(progress[0]!.history);
  expect(progress[2]!.current).toBe(2);
  expect(turns.slice(0, 3)).toEqual(["grants", "urgent", "grants"]);
  const data = turns.filter((turn) => turn !== "grants");
  expect(data.slice(0, 4)).toContain("sibling");
  expect(data.slice(0, 4)).toContain("history");
  expect(data.slice(0, 6).filter((turn) => turn === "sibling")).toHaveLength(2);
  const current = await b.sql`SELECT base_version, walk FROM conditions.peer_grant
    WHERE state = 'current'`;
  const [source] =
    await a.sql`SELECT version FROM conditions.source_publication WHERE source_id = ${EVENTS}`;
  const latest = { base_version: source?.["version"], walk: null };
  expect(current).toEqual([latest, latest]);
  expect(
    await b.sql`SELECT 1 FROM conditions.peer_situations(${clock.now()})
    WHERE record #>> '{headline,0,text}' LIKE '3 %'`,
  ).toHaveLength(15);
}, 60_000);

it("interrupts a stalled baseline when a control turn discovers a changed sibling", async () => {
  const pull = b.pull(A);
  await pull.round(known());
  ahead += 63;
  let wake = 0;
  pull.deps.wake = () => {
    wake++;
  };
  const send = pull.deps.fetchImpl;
  pull.deps.controlFetch = send;
  let signal!: () => void;
  const started = new Promise<void>((resolve) => {
    signal = resolve;
  });
  let aborted = false;
  let pause = true;
  pull.deps.fetchImpl = async (input, init) => {
    if (pause && String(input).endsWith("/peer/current")) {
      pause = false;
      signal();
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 6000);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timeout);
            aborted = true;
            resolve();
          },
          { once: true },
        );
      });
      if (aborted) throw new Error("preempted");
    }
    return send(input, init);
  };
  const data = pull.round(known());
  await Promise.race([
    started,
    data.then(() => {
      throw new Error("no baseline to interrupt");
    }),
  ]);
  ahead += 67;
  await poll(a, EVENTS, clock.now(), { situations: [situationDraft("urgent")] });
  await pull.controlRound(known());
  await data;
  expect(wake).toBe(1);
  expect(aborted).toBe(true);
  expect(
    await b.sql`SELECT id FROM conditions.peer_situations(${clock.now()}) WHERE id LIKE '%:urgent'`,
  ).toHaveLength(1);
  expect(failures()).toEqual([]);
}, 20_000);
