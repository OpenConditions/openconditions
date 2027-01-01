/**
 * Three federation services over signed HTTP, each with its own database: A
 * publishes, B receives from it, and C receives from A another area and asks
 * B for what B was given.
 */

import { listLatestObservations, listSituations } from "@openconditions/core";
import { disposeBatch, reconcileGrants } from "@openconditions/federation";
import { observationId, schemaVersions } from "@openconditions/model";
import {
  ensureObservationPartitions,
  eraseRecord,
  publishSources,
  retentionClasses,
  tombstoneRecords,
} from "@openconditions/storage";
import { setPermissions } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PULL_ROUTES } from "../pull-routes.js";
import caltrans from "./fixtures/caltrans-closure.json" with { type: "json" };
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
const C = "c.example.org";
const CALTRANS = caltrans.provenance.sourceId;

const net = new Network();
/**
 * Moves the services' clocks ahead of the real one, which signs and stamps. They
 * begin with a UTC day: a day and some hours later the first readings must not
 * yet wait for a rollup, whenever this runs.
 */
let ahead = 86_400 - (Math.floor(Date.now() / 1000) % 86_400);
const clock = { now: () => new Date(Date.now() + ahead * 1000).toISOString() };
let a: Service;
let b: Service;
let c: Service;

const NL = [3.2, 50.7, 7.3, 53.6];
const CALIFORNIA = [-124.5, 32.5, -114.1, 42];

beforeAll(async () => {
  const [pa, pb, pc] = await Promise.all([prepare(A), prepare(B), prepare(C)]);
  const flow = {
    source: FLOW,
    coverage: { observation: "current" },
    properties: ["traffic.speed"],
  };
  a = await start(
    net,
    pa,
    [
      { id: B, key: pb.key },
      { id: C, key: pc.key },
    ],
    clock,
  );
  b = await start(
    net,
    pb,
    [
      {
        id: A,
        key: pa.key,
        over: {
          receive: [
            { source: EVENTS, coverage: { situation: "events" } },
            { ...flow, area: NL },
            { source: CALTRANS, coverage: { situation: "current" } },
          ],
        },
      },
      { id: C, key: pc.key },
    ],
    clock,
  );
  c = await start(
    net,
    pc,
    [
      { id: A, key: pa.key, over: { receive: [{ ...flow, area: CALIFORNIA }] } },
      {
        id: B,
        key: pb.key,
        over: { receive: [{ source: EVENTS, coverage: { situation: "current" } }] },
      },
    ],
    clock,
  );
  await publishCatalogue(a, {}, [CALTRANS]);
  await ensureObservationPartitions(a.sql, {
    classes: retentionClasses(registry),
    now: new Date(),
  });
  await introduce(net, [a, b, c]);
}, 120_000);

afterAll(async () => {
  for (const service of [a, b, c]) await service?.close();
});

beforeEach(() => {
  net.tamper = undefined;
  net.seen.length = 0;
  for (const service of [a, b, c]) service.log.length = 0;
});

const runner = (sql: postgres.Sql) => ({
  execute: async <T>(query: string, params: unknown[] = []) =>
    (await sql.unsafe(query, params as never[])) as T,
});

/** What a reader of a service is shown of its situations, as its public API lists them. */
const situations = async ({ sql }: Service, source = EVENTS) =>
  (
    await listSituations(runner(sql), {
      scope: "public",
      sources: [source],
      at: new Date(clock.now()),
      limit: 100,
    })
  ).records.map((r) => (r["provenance"] as { recordId: string }).recordId);

const speeds = async ({ sql }: Service) =>
  (
    await listLatestObservations(runner(sql), registry, {
      scope: "public",
      at: new Date(clock.now()),
      limit: 100,
    })
  ).records.map((r) => (r["result"] as { value: number }).value);

function speed(local: string, value: number, at: string) {
  const draft = {
    class: "observation",
    kind: "observation",
    property: "traffic.speed",
    subject: { kind: "feature", featureId: `oc:feature:${FLOW}:${local}` },
    result: { type: "quantity", value, unit: "km/h" },
    phenomenonTime: { instant: at },
    aggregation: "instantaneous",
    temporality: "live",
    location: {
      geometry: { type: "Point", coordinates: [4.9, 52.37] },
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
    freshness: { fetchedAt: at },
  };
  return { id: observationId(FLOW, draft as never), ...draft };
}

describe("two services", () => {
  it("bring what holds at one to the readers of the other, and what happened in between to its history", async () => {
    await poll(a, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
    await poll(
      a,
      FLOW,
      clock.now(),
      { observations: [speed("s1", 80, clock.now())] },
      { complete: false },
    );
    const pull = await b.settle(A);
    expect(await situations(b)).toEqual(["lasting"]);
    expect(await speeds(b)).toEqual([80]);

    // B misses two polls while a road closes and reopens. Its original
    // confirmation is still valid when it asks for the intervening events.
    ahead += 125;
    await poll(a, EVENTS, clock.now(), {
      situations: [situationDraft("lasting"), situationDraft("closed")],
    });
    ahead += 125;
    await poll(a, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
    await b.settle(A, pull);
    expect(await situations(b)).toEqual(["lasting"]);
    const events = await b.sql<{ operation: string; id: string }[]>`
      SELECT operation, split_part(record_id, ':', 4) AS id FROM conditions.peer_event
       ORDER BY version, ordinal`;
    expect(events.map((e) => [e.operation, e.id])).toEqual([
      ["create", "lasting"],
      ["create", "closed"],
      ["delete", "closed"],
    ]);
    // Nothing of it is in any table of B's own.
    for (const table of [
      "situation",
      "observation_latest",
      "observation",
      "federation_outbox",
      "federation_erasure",
      "report_evidence",
    ]) {
      const [row] = await b.sql.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM conditions.${table}`,
      );
      expect(row?.n, table).toBe(0);
    }
  });

  it("lose expired coverage in an hour away, and recover it and the intervening events at once", async () => {
    const pull = await b.settle(A);
    ahead += 1800;
    await poll(a, EVENTS, clock.now(), {
      situations: [situationDraft("lasting"), situationDraft("hour-away")],
    });
    ahead += 1800;
    await poll(a, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
    expect(await situations(b)).toEqual([]);
    await b.settle(A, pull);
    expect(await situations(b)).toEqual(["lasting"]);
    // Nobody polled the other source meanwhile, so its readings ended. Neither is given up for that.
    expect(await speeds(b)).toEqual([]);
    expect(b.log.join()).not.toContain("was released");

    ahead += 125;
    await poll(a, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
    await poll(
      a,
      FLOW,
      clock.now(),
      { observations: [speed("s1", 80, clock.now())] },
      { complete: false },
    );
    await b.settle(A, pull);
    expect(await situations(b)).toEqual(["lasting"]);
    expect(await speeds(b)).toEqual([80]);
    const events = await b.sql<{ operation: string }[]>`
      SELECT operation FROM conditions.peer_event WHERE record_id = ${`oc:situation:${EVENTS}:hour-away`}
       ORDER BY version, ordinal`;
    expect(events.map((e) => e.operation)).toEqual(["create", "delete"]);
  });

  it("send a disjoint subscriber no reading, and journal none for anybody", async () => {
    const pull = await c.settle(A);
    net.seen.length = 0;
    for (let i = 0; i < 3; i += 1) {
      ahead += 125;
      await poll(
        a,
        FLOW,
        clock.now(),
        { observations: [speed("s1", 60 + i, clock.now())] },
        { complete: false },
      );
      await c.settle(A, pull);
    }
    // A check a poll, and never a page.
    expect(net.seen.filter((e) => e.from === C && e.to === A).map((e) => e.path)).toEqual(
      Array(3).fill(PULL_ROUTES.checks),
    );
    expect(net.seen.map((e) => e.body).join()).not.toContain("traffic.speed");
    const [readings] = await a.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.federation_outbox WHERE source_id = ${FLOW}`;
    expect(readings?.n).toBe(0);
    await b.settle(A);
    expect(await speeds(b)).toEqual([62]);
  });

  it("go on after a restart from the page that was reached", async () => {
    await poll(a, EVENTS, clock.now(), {
      situations: Array.from({ length: 30 }, (_, i) =>
        // Large enough that a page holds a third of them.
        ({ ...situationDraft(`r${i}`), headline: [{ lang: "en", text: "x".repeat(70_000) }] }),
      ),
    });
    ahead += 125;
    const [before] = await b.sql<{ ref: string }[]>`
      SELECT ref::text AS ref FROM conditions.peer_grant WHERE source_id = ${EVENTS}`;
    let pages = 0;
    net.tamper = async (e) => {
      if (e.path === PULL_ROUTES.current && ++pages === 2) throw new TypeError("socket hang up");
      return undefined;
    };
    const pull = b.pull(A);
    const [known] = [...b.peers.forExchange("all")];
    expect(await pull.round(known as never)).toBeGreaterThan(0);
    expect(b.log.at(-1)).toContain("could not be reached");
    const [reached] = await b.sql<{ page: number }[]>`
      SELECT (walk ->> 'page')::int AS page FROM conditions.peer_grant WHERE ref = ${before?.ref ?? 0}`;
    expect(reached?.page).toBe(2);
    expect(await situations(b)).not.toHaveLength(30);
    net.tamper = undefined;
    await b.settle(A);
    expect(await situations(b)).toHaveLength(30);
    await poll(a, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
    ahead += 125;
    await b.settle(A);
    expect(await situations(b)).toEqual(["lasting"]);
  });

  it("take no answer whose bytes, signer or question is another's", async () => {
    ahead += 125;
    await poll(a, EVENTS, clock.now(), {
      situations: [situationDraft("lasting"), situationDraft("forged")],
    });
    const [known] = [...b.peers.forExchange("all")];
    net.tamper = async (e) =>
      e.path === PULL_ROUTES.current ? e.body.replaceAll("forged", "altered") : undefined;
    await b.pull(A).round(known as never);
    expect(b.log.at(-1)).toContain("does not carry the peer's signature");
    // The signed answer to an earlier question.
    let earlier: string | undefined;
    net.tamper = async (e) => {
      if (e.path !== PULL_ROUTES.checks) return undefined;
      const replayed = earlier;
      earlier = e.body;
      return replayed;
    };
    await b.pull(A).round(known as never);
    await b.pull(A).round(known as never);
    expect(b.log.at(-1)).toContain("does not carry the peer's signature");
    net.tamper = undefined;
    const [health] = await b.sql<{ signature_failures: number }[]>`
      SELECT signature_failures FROM conditions.federation_peer_health WHERE peer_id = ${A}`;
    expect(health?.signature_failures).toBe(2);
    await b.settle(A);
    expect(await situations(b)).toEqual(["forged", "lasting"]);
  });

  it("read a source whole when its publisher does not know its own notes, ever later if it never does", async () => {
    const pull = await b.settle(A);
    const shownBefore = await situations(b);
    const forgotten = () => b.sql`
      UPDATE conditions.peer_grant SET base = 'AAAA' WHERE source_id = ${EVENTS} AND state = 'current'`;
    const wholeReads = async (later: number) => {
      net.seen.length = 0;
      ahead += later;
      await b.settle(A, pull);
      return net.take(B, A, PULL_ROUTES.current).filter(({ status, body }) => {
        const page = JSON.parse(body);
        return (
          status === 200 && page.source === EVENTS && page.page === 1 && page.baseVersion === null
        );
      }).length;
    };
    b.log.length = 0;
    await forgotten();
    expect(await wholeReads(305)).toBe(1);
    expect(b.log.join()).not.toContain("did not know");
    // It happens again at once: the next whole read waits, and the one after it longer.
    for (const [times, wait] of [
      [2, 20],
      [3, 40],
    ] as const) {
      await forgotten();
      expect(await wholeReads(305)).toBe(0);
      expect(b.log.join()).toContain(`${times} times in a row`);
      expect(await wholeReads(wait - 5)).toBe(0);
      expect(await wholeReads(10)).toBe(1);
    }
    // Once it knows them again, that is over.
    expect(await wholeReads(305)).toBe(0);
    await forgotten();
    expect(await wholeReads(305)).toBe(1);

    // The same for the note a walk under way goes on by.
    expect(await wholeReads(305)).toBe(0);
    await b.sql`
      UPDATE conditions.peer_grant SET walk = ${b.sql.json({
        id: crypto.randomUUID(),
        page: 2,
        next: "AAAA",
        base: null,
        baseVersion: null,
        startVersion: null,
        class: null,
        through: 0,
        evidence: null,
      })} WHERE source_id = ${EVENTS} AND state = 'current'`;
    expect(await wholeReads(305)).toBe(1);
    expect(await situations(b)).toEqual(shownBefore);
  });

  it("never pass on what they were given", async () => {
    expect((await situations(b)).length).toBeGreaterThan(0);
    await c.settle(B);
    expect(c.log.join()).toContain(`${EVENTS} of ${B} refused`);
    expect(await situations(c)).toEqual([]);
  });

  it("carry a record of a parser only its publisher has, corrected and withdrawn as any other", async () => {
    expect(schemaVersions(registry).join(" ")).not.toMatch(/caltrans|datex/);
    const closureOf = (text?: string) => ({
      ...caltrans,
      id: `oc:situation:${CALTRANS}:T1`,
      ...(text === undefined ? {} : { headline: [{ lang: "en", text }] }),
      provenance: {
        ...caltrans.provenance,
        sourceFormat: "a-parser-of-the-peers-own",
        recordId: "T1",
      },
      freshness: { fetchedAt: clock.now() },
    });
    const seen = async () => {
      const rows = await b.sql<{ record: { headline?: { text: string }[]; effects: unknown } }[]>`
        SELECT record FROM conditions.peer_situations(${clock.now()}) WHERE source_id = ${CALTRANS}`;
      return rows.map((r) => r.record);
    };
    await poll(a, CALTRANS, clock.now(), { situations: [closureOf()] });
    ahead += 700;
    await b.settle(A);
    expect(await seen()).toMatchObject([
      {
        effects: caltrans.effects,
        provenance: { sourceFormat: "a-parser-of-the-peers-own", instanceId: A },
      },
    ]);
    await poll(a, CALTRANS, clock.now(), {
      situations: [closureOf("Closed until further notice")],
    });
    ahead += 125;
    await b.settle(A);
    expect((await seen())[0]?.headline).toMatchObject([{ text: "Closed until further notice" }]);
    await poll(a, CALTRANS, clock.now(), { situations: [] });
    ahead += 125;
    await b.settle(A);
    expect(await seen()).toEqual([]);
  });

  it("remember an erased statement when only its received events remain", async () => {
    const report = situationDraft("temporary");
    const lasting = situationDraft("lasting");
    await poll(a, EVENTS, clock.now(), { situations: [lasting] });
    const pull = await b.settle(A);
    ahead += 125;
    await poll(a, EVENTS, clock.now(), { situations: [lasting, report] });
    ahead += 125;
    await poll(a, EVENTS, clock.now(), { situations: [lasting] });
    await b.settle(A, pull);
    const history = () =>
      b.sql`SELECT record FROM conditions.peer_event WHERE record_id = ${report.id}`;
    expect(await history()).toHaveLength(2);
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_record WHERE record_id = ${report.id}`,
    ).toHaveLength(0);
    expect(
      await eraseRecord(
        b.sql,
        { class: "situation", id: report.id },
        {
          registry,
          instanceId: B,
          now: clock.now(),
        },
      ),
    ).toBe("erased");
    // Nobody can read it from that moment, and the next round of upkeep deletes it.
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_events(${clock.now()}) WHERE record_id = ${report.id}`,
    ).toHaveLength(0);
    while (await disposeBatch(b.sql));
    expect(await history()).toHaveLength(0);

    ahead += 125;
    await poll(a, EVENTS, clock.now(), {
      situations: [
        lasting,
        situationDraft("renamed", { headline: "temporary" }),
        situationDraft("new"),
      ],
    });
    await b.settle(A, pull);
    expect((await situations(b)).sort()).toEqual(["lasting", "new"]);
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_event WHERE record_id LIKE '%:renamed'`,
    ).toHaveLength(0);
    ahead += 125;
    await poll(a, EVENTS, clock.now(), { situations: [lasting] });
    await b.settle(A, pull);
  });

  it("are still told of erasures in what one no longer wants of the other", async () => {
    await poll(a, EVENTS, clock.now(), {
      situations: [situationDraft("lasting"), situationDraft("given-up")],
    });
    const pull = await b.settle(A);
    const told = async () => {
      const [row] = await b.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM conditions.peer_event WHERE record_id LIKE '%:given-up'`;
      return row?.n;
    };
    expect(await told()).toBe(1);
    // The configuration loses its last selection, and the process starts anew.
    await reconcileGrants(b.sql, new Map([[A, []]]), [A], clock.now());
    expect(await situations(b)).toEqual([]);
    const emptied = await b.settle(A, b.pull(A, []));
    expect(await told()).toBe(1);
    await publishSources(a.sql, [EVENTS], (publication) =>
      tombstoneRecords(
        publication,
        EVENTS,
        "situation",
        [`oc:situation:${EVENTS}:given-up`],
        "rights_revoked",
        { registry, now: clock.now() },
      ),
    );
    ahead += 305;
    await b.settle(A, emptied);
    expect(await told()).toBe(0);
    // It is configured again.
    ahead += 86_400;
    await poll(a, EVENTS, clock.now(), { situations: [situationDraft("lasting")] });
    await poll(
      a,
      FLOW,
      clock.now(),
      { observations: [speed("s1", 62, clock.now())] },
      { complete: false },
    );
    await b.settle(A, pull);
    expect(await situations(b)).toEqual(["lasting"]);
  });

  it("learn of an erasure while pages are being read, and of a denial at the next check", async () => {
    const pull = await b.settle(A);
    ahead += 125;
    await poll(a, EVENTS, clock.now(), {
      situations: [situationDraft("lasting"), situationDraft("private")],
    });
    await b.settle(A, pull);
    expect(await situations(b)).toContain("private");
    await publishSources(a.sql, [EVENTS], (publication) =>
      tombstoneRecords(
        publication,
        EVENTS,
        "situation",
        [`oc:situation:${EVENTS}:private`],
        "rights_revoked",
        {
          registry,
          now: clock.now(),
        },
      ),
    );
    ahead += 305;
    net.seen.length = 0;
    await b.settle(A, pull);
    const paths = net.seen.filter((e) => e.from === B).map((e) => e.path);
    expect(paths.slice(0, 2)).toEqual([PULL_ROUTES.checks, PULL_ROUTES.controls]);
    const [left] = await b.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.peer_event WHERE record_id LIKE '%:private'`;
    expect(left?.n).toBe(0);

    await setPermissions(a.sql, EVENTS, { redistribute: "no" });
    ahead += 305;
    // The other source goes on, and is not affected.
    await poll(
      a,
      FLOW,
      clock.now(),
      { observations: [speed("s1", 62, clock.now())] },
      { complete: false },
    );
    await b.settle(A, pull);
    expect(await situations(b)).toEqual([]);
    expect(await speeds(b)).toEqual([62]);
    await setPermissions(a.sql, EVENTS);
  });
});
