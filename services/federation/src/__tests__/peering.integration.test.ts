/**
 * Three federation services over signed HTTP, each with its own database: A
 * publishes, B receives from it, and C receives from A another area and asks
 * B for what B was given.
 */
import { listLatestObservations, listSituations } from "@openconditions/core";
import { observationId, schemaVersions } from "@openconditions/model";
import {
  ensureObservationPartitions,
  publishSources,
  retentionClasses,
  tombstoneRecords,
} from "@openconditions/storage";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PageLane, PULL_ROUTES } from "../pull-routes.js";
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
/** Moves the services' clocks ahead of the real one, which signs and stamps. */
let ahead = 0;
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

    // B is away while a road is closed and opened again.
    ahead += 1800;
    await poll(a, EVENTS, clock.now(), {
      situations: [situationDraft("lasting"), situationDraft("closed")],
    });
    ahead += 1800;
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
      "report_evidence",
    ]) {
      const [row] = await b.sql.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM conditions.${table}`,
      );
      expect(row?.n, table).toBe(0);
    }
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

    await a.sql`UPDATE conditions.source SET restricted = true, restricted_since = now() WHERE id = ${EVENTS}`;
    ahead += 305;
    await b.settle(A, pull);
    expect(await situations(b)).toEqual([]);
    expect(await speeds(b)).toEqual([62]);
    await a.sql`UPDATE conditions.source SET restricted = false, restricted_since = NULL WHERE id = ${EVENTS}`;
  });
});

it("a lane lets so many pages be made at once, and turns away more than may wait", async () => {
  const lane = new PageLane(1, 1);
  let finish = () => {};
  const first = lane.run(
    () =>
      new Promise<string>((resolve) => {
        finish = () => resolve("first");
      }),
  );
  const second = lane.run(async () => "second");
  expect(await lane.run(async () => "third")).toBeUndefined();
  finish();
  expect(await Promise.all([first, second])).toEqual(["first", "second"]);
  await expect(lane.run(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
  expect(await lane.run(async () => "after")).toBe("after");
});
