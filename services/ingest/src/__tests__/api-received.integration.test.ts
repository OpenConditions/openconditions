import { SecretsKey } from "@openconditions/core/server";
import {
  heldGrants,
  landCurrentPage,
  nextPageRequest,
  type PublisherContext,
  readCurrentPage,
  requestGrants,
  type Selection,
  switchAuthority,
  takeGrants,
} from "@openconditions/federation";
import { schemaVersions } from "@openconditions/model";
import {
  ensureObservationPartitions,
  publishSources,
  retentionClasses,
  type SnapshotDrafts,
  syncSources,
  writeSnapshotIn,
} from "@openconditions/storage";
import {
  acceptSource,
  createTestDatabase,
  setPermissions,
  TEST_SECRETS_KEY,
  type TestDatabase,
  trustedClock,
} from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { readCompletePublicSnapshot } from "../api/traff.js";
import * as queries from "../query-runner.js";
import { RecordStreams, type StreamRequest } from "../record-stream.js";
import { draft } from "./helpers/flow-series.js";
import { registry, situationDraft } from "./helpers/situations.js";

/**
 * The public API over an instance that reads three sources from a peer: what
 * it lists, what it withholds, and that a peer's data stays out of every
 * table of its own.
 */
type Rec = Record<string, unknown>;

const PEER = "peer.example.org";
const INSTANCE = "maps.example.org";
const EVENTS = "nl-ndw-events";
const FLOW = "nl-ndw-flow";
const PARKING = "nl-parking";
const OWN = "de-autobahn-events";
const FETCHED_AT = "2026-09-06T10:00:00.000Z";
const SITE = `oc:feature:${FLOW}:s1`;

let now = "2026-09-06T10:01:00.000Z";
let theirs: TestDatabase;
let ours: TestDatabase;
let app: ReturnType<typeof Fastify>;

const source = (id: string) => ({
  id,
  domain: "roads",
  format: "datex2",
  product: id,
  tier: "authoritative",
  country: id === OWN ? "DE" : "NL",
  operator: id,
  license: "CC0-1.0",
  attribution: id,
  restricted: false,
  cadenceSec: 60,
  freshnessWindowSec: 600,
});

const location = {
  geometry: { type: "Point", coordinates: [4.9, 52.4] },
  extent: "point",
  geometryOrigin: "source",
  fuzziness: "exact",
};
const provenance = (sourceId: string, recordId: string) => ({
  origin: "feed",
  sourceId,
  sourceFormat: "datex2",
  accessMode: "bulk",
  recordId,
  attribution: { provider: "NDW", license: "CC0-1.0" },
  privacy: { class: "authoritative" },
});
const freshness = { fetchedAt: FETCHED_AT };

const site: Rec = {
  id: SITE,
  class: "feature",
  kind: "measurement_site",
  type: "traffic",
  temporality: "static",
  lifecycle: "operational",
  details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
  location,
  provenance: provenance(FLOW, "s1"),
  freshness,
};
const speed = draft(
  FLOW,
  {
    site: "s1",
    at: FETCHED_AT,
    geometry: { type: "Point", coordinates: [4.9, 52.4] },
    attribution: { provider: "NDW", license: "CC0-1.0" },
  },
  "traffic.speed",
  { type: "quantity", value: 81, unit: "km/h" },
);
const rate: Rec = {
  id: `oc:offer:${PARKING}:r1`,
  class: "offer",
  kind: "parking_rate",
  temporality: "static",
  subject: { class: "feature", id: `oc:feature:${PARKING}:p1` },
  currency: "EUR",
  elements: [
    { components: [{ type: "parking_time", price: { amount: "2.50", currency: "EUR" } }] },
  ],
  validity: { status: "active" },
  location,
  provenance: provenance(PARKING, "r1"),
  freshness,
};

/** One accepted poll of a source at an instance. */
async function poll(db: TestDatabase, instanceId: string, id: string, drafts: SnapshotDrafts) {
  await publishSources(db.sql, [id], async (publication) => {
    const summary = await writeSnapshotIn(publication, id, drafts, {
      registry,
      instanceId,
      now: FETCHED_AT,
      complete: true,
    });
    expect(summary.rejected).toEqual([]);
    await publication.tx`
      INSERT INTO conditions.source_status
        (source, last_success_at, last_publication_at, updated_at)
      VALUES (${id}, ${FETCHED_AT}, ${FETCHED_AT}, ${FETCHED_AT}) ON CONFLICT DO NOTHING`;
    const [known] = await publication.tx`
      SELECT 1 FROM conditions.source_endpoint WHERE source_id = ${id}`;
    const [timing] = await publication.tx<{ cadenceSec: number; windowSec: number }[]>`
      SELECT cadence_sec AS "cadenceSec", freshness_window_sec AS "windowSec"
        FROM conditions.source WHERE id = ${id}`;
    if (!known) await acceptSource(publication.tx, id, FETCHED_AT, timing);
  });
}

/** Takes the grants of the peer and reads each whole, as the federation service does. */
async function pull(selections: Selection[]) {
  const publisher: PublisherContext = {
    sql: theirs.sql,
    key: SecretsKey.parse(TEST_SECRETS_KEY),
    origin: PEER,
    now: () => now,
    offerTo: () => ({}),
  };
  const receiver = {
    sql: ours.sql,
    registry,
    localInstanceId: INSTANCE,
    now: () => now,
    peerVersions: schemaVersions(registry),
  };
  const answer = await requestGrants(publisher, INSTANCE, selections);
  const taken = await takeGrants(
    receiver,
    PEER,
    selections.map((selection) => ({ selection })),
    answer,
  );
  for (;;) {
    const waiting = (await heldGrants(ours.sql, PEER)).find((g) => g.state === "pending");
    if (waiting === undefined) return taken;
    const next = await nextPageRequest(receiver, waiting);
    if (next === undefined) throw new Error("the walk cannot go on");
    const read = await readCurrentPage(publisher, INSTANCE, next.request);
    if (!read.ok) throw new Error(JSON.stringify(read.refusal));
    const page = JSON.parse(JSON.stringify(read.value.page)) as typeof read.value.page;
    const landed = await landCurrentPage(receiver, next.grant, next.request, page);
    expect(landed).toMatchObject({ status: "landed", refused: [] });
  }
}

async function get(url: string): Promise<Rec> {
  const res = await app.inject({ method: "GET", url });
  expect(res.statusCode, `${url} ${res.body}`).toBe(200);
  return res.json() as Rec;
}
const status = async (url: string) => (await app.inject({ method: "GET", url })).statusCode;
const idsOf = (body: Rec) => (body["records"] as Rec[]).map((r) => r["id"]);

/** Every id a walk over `path` returns, one record a page. */
async function walk(path: string, filters = ""): Promise<unknown[]> {
  const seen: unknown[] = [];
  for (let cursor: unknown = ""; cursor !== null; ) {
    const after = cursor === "" ? "" : `&cursor=${encodeURIComponent(String(cursor))}`;
    const body = await get(`${path}?limit=1${filters}${after}`);
    seen.push(...idsOf(body));
    cursor = body["next"];
  }
  return seen;
}

const chooses = (id: string, origin: string | null) =>
  switchAuthority(ours.sql, { sourceId: id, aliases: [], origin, by: "test", now });

const events = (local: string) => `oc:situation:${EVENTS}:${local}`;

beforeAll(async () => {
  [theirs, ours] = await Promise.all([createTestDatabase(), createTestDatabase()]);
  for (const db of [theirs, ours]) {
    await trustedClock(db.sql);
    await ensureObservationPartitions(db.sql, {
      classes: retentionClasses(registry),
      now: new Date(FETCHED_AT),
    });
    await syncSources(db.sql, [EVENTS, FLOW, PARKING, OWN].map(source) as never);
  }
  await poll(theirs, PEER, EVENTS, {
    situations: [situationDraft("n1", {}, EVENTS), situationDraft("n2", {}, EVENTS)],
  });
  await poll(theirs, PEER, FLOW, { features: [site], observations: [speed] });
  await poll(theirs, PEER, PARKING, { offers: [rate] });
  // This instance collects one source of its own, and collected the peer's events itself before.
  await poll(ours, INSTANCE, OWN, { situations: [situationDraft("d1"), situationDraft("d2")] });
  await poll(ours, INSTANCE, EVENTS, { situations: [situationDraft("mine", {}, EVENTS)] });
  await chooses(EVENTS, PEER);

  app = Fastify();
  registerApiRoutes(app, ours.sql, { registry, now: () => new Date(now), coverageMaxAgeMs: 0 });
  await app.ready();
  const outcomes = await pull([
    { source: EVENTS, coverage: { situation: "current" } },
    {
      source: FLOW,
      coverage: { feature: "current", observation: "current" },
      properties: ["traffic.speed"],
    },
    { source: PARKING, coverage: { offer: "current" } },
  ]);
  expect(outcomes).toHaveLength(3);
}, 120_000);

afterAll(async () => {
  await app?.close();
  await Promise.all([theirs?.close(), ours?.close()]);
}, 30_000);

it("lists what a peer sent after this instance's own, a source from one origin only", async () => {
  const own = ["d1", "d2"].map((local) => `oc:situation:${OWN}:${local}`);
  expect(await walk("/situations")).toEqual([...own, events("n1"), events("n2")]);
  // What this instance collected of the source itself is neither listed nor found by a filter.
  expect(idsOf(await get(`/situations?source=${EVENTS}`))).toEqual([events("n1"), events("n2")]);
  expect(await status(`/situations/${encodeURIComponent(events("mine"))}`)).toBe(404);

  // What this instance bound to its roads was its own copy of the record.
  await ours.sql`
    INSERT INTO conditions.record_binding
      (record_class, record_id, status, direction_mode, resolver_version, geom_hash,
       record_revision, bound_at)
    VALUES ('situation', ${events("n1")}, 'exact', 'both', 'test', '', 1, now())`;
  const { record, binding } = (await get(`/situations/${encodeURIComponent(events("n1"))}`)) as {
    record: Rec;
    binding: unknown;
  };
  expect(binding).toBeNull();
  expect(record).toMatchObject({
    id: events("n1"),
    provenance: { instanceId: PEER, originChain: [{ instanceId: PEER, viaPeer: PEER }] },
    // How long it may be shown without another answer of the peer's.
    freshness: { expiresAt: "2026-09-06T11:00:00.000Z" },
  });
});

it("lists a peer's situations for the uses its grant names, and this instance's own for any", async () => {
  const own = ["d1", "d2"].map((local) => `oc:situation:${OWN}:${local}`);
  const both = [...own, events("n1"), events("n2")];
  const grants = (uses: string[]) => ours.sql`
    UPDATE conditions.peer_grant SET terms = jsonb_set(terms, '{uses}', ${ours.sql.json(uses)})
     WHERE source_id = ${EVENTS}`;
  const listed = async () => ({
    unnamed: idsOf(await get("/situations")),
    display: idsOf(await get("/situations?use=display")),
    alerts: idsOf(await get("/situations?use=alerts")),
    routing: idsOf(await get("/situations?use=routing")),
  });
  // The grant was taken without naming a use, which is display alone.
  expect(await listed()).toEqual({ unnamed: both, display: both, alerts: own, routing: own });
  try {
    await grants(["display", "alerts"]);
    expect(await listed()).toEqual({ unnamed: both, display: both, alerts: both, routing: own });
    await grants(["alerts"]);
    expect(await listed()).toEqual({ unnamed: own, display: own, alerts: both, routing: own });
  } finally {
    await grants(["display"]);
  }
  expect(await status("/situations?use=navigation")).toBe(400);

  // The cursor goes on among the records of the same use.
  expect(await walk("/situations", "&use=alerts")).toEqual(own);
});

it("lists a peer's closures before what closes nothing here", async () => {
  const own = (local: string) => `oc:situation:${OWN}:${local}`;
  const order = async () => walk("/situations", "&order=closures");
  const opens = (table: "situation" | "peer_record", id: string, closes: boolean) => {
    const kind = closes ? "closure" : "roadworks";
    const idOf = ours.sql(table === "situation" ? "id" : "record_id");
    return ours.sql`
      UPDATE conditions.${ours.sql(table)}
         SET kind = ${kind}, record = jsonb_set(record, '{kind}', to_jsonb(${kind}::text))
       WHERE ${idOf} = ${id}`;
  };
  expect(await order()).toEqual([own("d1"), own("d2"), events("n1"), events("n2")]);
  const [{ record } = { record: {} }] = await ours.sql<{ record: Rec }[]>`
    SELECT record FROM conditions.peer_record WHERE record_id = ${events("n1")}`;
  const effects = ours.sql`UPDATE conditions.situation_effect SET kind = 'advisory'
     WHERE situation_id = ${own("d1")}`;
  try {
    await effects;
    await opens("situation", own("d1"), false);
    await opens("peer_record", events("n1"), false);
    // It still closes the road by its effect.
    expect(await order()).toEqual([own("d2"), events("n1"), events("n2"), own("d1")]);
    await ours.sql`UPDATE conditions.peer_record
        SET record = jsonb_set(record, '{effects}', '[]') WHERE record_id = ${events("n1")}`;
    expect(await order()).toEqual([own("d2"), events("n2"), own("d1"), events("n1")]);
  } finally {
    await ours.sql`UPDATE conditions.situation_effect SET kind = 'closure'
       WHERE situation_id = ${own("d1")}`;
    await opens("situation", own("d1"), true);
    await ours.sql`UPDATE conditions.peer_record SET kind = 'closure', record = ${ours.sql.json(record as never)}
       WHERE record_id = ${events("n1")}`;
  }
});

it("leaves what a peer sent out of the feeds navigation routes by", async () => {
  const own = ["d1", "d2"].map((local) => `oc:situation:${OWN}:${local}`);
  expect(await walk("/situations")).toHaveLength(4);
  for (const format of ["TraFF", "CIFS"] as const) {
    const { records } = await readCompletePublicSnapshot(ours.sql, format, { at: new Date(now) });
    expect(records.map((r) => r["id"])).toEqual(own);
  }
  for (const url of ["/traff.xml", "/traff/comaps.xml?bbox=52,4,53,5", "/cifs.xml", "/cifs.json"]) {
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode, `${url} ${res.body}`).toBe(200);
    expect(res.body).not.toContain(EVENTS);
  }
});

it("gives a received feature with its latest reading, and no history of it", async () => {
  expect(idsOf(await get("/features?kind=measurement_site"))).toEqual([SITE]);
  const feature = await get(`/features/${encodeURIComponent(SITE)}?expand=latest`);
  expect(JSON.stringify(feature)).toContain('"value":81');

  const latest = await get("/observations/latest?property=traffic.speed");
  expect(latest["records"]).toMatchObject([
    { subject: { featureId: SITE }, result: { value: 81 }, provenance: { instanceId: PEER } },
  ]);
  expect(idsOf(await get("/offers"))).toEqual([rate["id"]]);
});

it("counts what a peer sent in the coverage", async () => {
  const coverage = JSON.stringify(await get("/coverage"));
  for (const kind of ["measurement_site", "parking_rate", "traffic.speed"]) {
    expect(coverage, kind).toContain(kind);
  }
});

it.each([
  ["a cancelled situation", "/situations", "situation", { status: "cancelled" }],
  ["an ended situation", "/situations", "situation", { status: "ended" }],
  ["a situation past its end", "/situations", "situation", { end: "2000-01-01T00:00:00Z" }],
  ["an offer past its end", "/offers", "offer", { end: "2000-01-01T00:00:00Z" }],
] as const)("neither lists nor counts %s of a peer", async (_, path, cls, validity) => {
  const counted = async () =>
    ((await get("/coverage"))["coverage"] as Rec[])
      .filter((row) => row["class"] === cls)
      .reduce((sum, row) => sum + Number(row["records"]), 0);
  const before = [(await walk(path)).length, await counted()];
  expect(before[1]).toBe(before[0]);
  const [changed] = await ours.sql<{ ref: string; record: Rec }[]>`
    SELECT ref, record FROM conditions.peer_record WHERE class = ${cls} ORDER BY ref LIMIT 1`;
  const { ref, record } = changed!;
  const over = { ...record, validity: { ...(record["validity"] as Rec), ...validity } };
  try {
    await ours.sql`UPDATE conditions.peer_record SET record = ${ours.sql.json(over as never)} WHERE ref = ${ref}`;
    expect(await walk(path)).toHaveLength(before[0]! - 1);
    expect(await counted()).toBe(before[0]! - 1);
  } finally {
    await ours.sql`UPDATE conditions.peer_record SET record = ${ours.sql.json(record as never)} WHERE ref = ${ref}`;
  }
});

it("writes nothing a peer sent into this instance's own tables", async () => {
  const [row] = await ours.sql`
    SELECT (SELECT count(*)::int FROM conditions.situation WHERE instance_id <> ${INSTANCE}) AS situations,
           (SELECT count(*)::int FROM conditions.feature) AS features,
           (SELECT count(*)::int FROM conditions.offer) AS offers,
           (SELECT count(*)::int FROM conditions.observation_latest) AS latest,
           (SELECT count(*)::int FROM conditions.observation) AS history,
           (SELECT count(*)::int FROM conditions.federation_outbox
             WHERE record_id LIKE ${`%:n1`}) AS journalled,
           (SELECT count(*)::int FROM conditions.binding_queue
             WHERE record_id LIKE ${`%:n1`}) AS bound`;
  expect(row).toEqual({
    situations: 0,
    features: 0,
    offers: 0,
    latest: 0,
    history: 0,
    journalled: 0,
    bound: 0,
  });
});

it("withholds from the public what its own catalogue restricts, whoever sent it", async () => {
  await setPermissions(ours.sql, FLOW, { redistribute: "no" });
  try {
    expect(idsOf(await get("/features?kind=measurement_site"))).toEqual([]);
    expect(idsOf(await get("/observations/latest?property=traffic.speed"))).toEqual([]);
    expect(await status(`/features/${encodeURIComponent(SITE)}`)).toBe(404);
  } finally {
    await setPermissions(ours.sql, FLOW);
  }
});

// Commit a real change on a second connection after the local statement
// returns and before the route can ask for received rows, including lookahead.
async function duringList(
  url: string,
  change: () => Promise<void>,
  pollStream?: () => Promise<Rec>,
) {
  const create = queries.runner;
  const barrier = vi.fn(change);
  const spy = vi.spyOn(queries, "runner").mockImplementation((...args) => {
    const db = create(...args);
    return {
      async execute<T>(query: string, params?: unknown[]) {
        const rows = await db.execute<T>(query, params);
        if (query.includes("FROM conditions.situation s") && !barrier.mock.calls.length)
          await barrier();
        return rows;
      },
    };
  });
  const server = Fastify();
  try {
    registerApiRoutes(server, ours.sql, { registry, now: () => new Date(now) });
    const answer = await server.inject({ method: "GET", url });
    expect(answer.statusCode, answer.body).toBe(200);
    const page = pollStream ? await pollStream() : (answer.json() as Rec);
    expect(barrier).toHaveBeenCalledTimes(1);
    return page;
  } finally {
    spy.mockRestore();
    await server.close();
  }
}

it("shows this instance's own again once the operator said so and it was collected", async () => {
  await chooses(EVENTS, null);
  // What the peer sent stays until the source has been collected here again.
  expect(idsOf(await get(`/situations?source=${EVENTS}`))).toEqual([events("n1"), events("n2")]);
  now = "2026-09-06T10:02:00.000Z";
  await acceptSource(ours.sql, EVENTS, now);
  const before = await duringList(`/situations?source=${EVENTS}`, async () => {
    await ours.sql`SELECT conditions.settle_authority(${EVENTS}, ${now})`;
  });
  expect(idsOf(before)).toEqual([events("n1"), events("n2")]);
  for (const record of before["records"] as Rec[])
    expect(record).toMatchObject({ provenance: { instanceId: PEER } });
  expect(idsOf(await get(`/situations?source=${EVENTS}`))).toEqual([events("mine")]);
  expect(await status(`/situations/${encodeURIComponent(events("n1"))}`)).toBe(404);
});

it("keeps local records and lookahead together when a peer takes over mid-page", async () => {
  now = "2026-09-06T10:03:00.000Z";
  await chooses(EVENTS, PEER);
  const before = await duringList("/situations?limit=3", async () => {
    await pull([{ source: EVENTS, coverage: { situation: "current" } }]);
  });
  expect(idsOf(before)).toEqual([
    `oc:situation:${OWN}:d1`,
    `oc:situation:${OWN}:d2`,
    events("mine"),
  ]);
  expect(before["next"]).toBeNull();
  expect(idsOf(await get(`/situations?source=${EVENTS}`))).toEqual([events("n1"), events("n2")]);
});

it("keeps a stream refresh on one origin even when the new origin shares an id", async () => {
  now = "2026-09-06T10:04:00.000Z";
  await chooses(EVENTS, null);
  await poll(ours, INSTANCE, EVENTS, {
    situations: [situationDraft("mine", {}, EVENTS), situationDraft("n1", {}, EVENTS)],
  });
  await acceptSource(ours.sql, EVENTS, now);
  // Capture the route's actual poll. Keep networking out of the barrier.
  let read: StreamRequest["read"] | undefined;
  const open = vi.spyOn(RecordStreams.prototype, "open").mockImplementation((request) => {
    read = request.read;
    request.output.end();
    return () => {};
  });
  try {
    const before = await duringList(
      `/stream?source=${EVENTS}`,
      async () => {
        await ours.sql`SELECT conditions.settle_authority(${EVENTS}, ${now})`;
      },
      async () => {
        if (!read) throw new Error("no stream poll registered");
        const records: Rec[] = [];
        await read((page) => {
          records.push(...page);
          return true;
        });
        return { records };
      },
    );
    expect(idsOf(before)).toEqual([events("n1"), events("n2")]);
    for (const record of before["records"] as Rec[])
      expect(record).toMatchObject({ provenance: { instanceId: PEER } });
    expect(idsOf(await get(`/situations?source=${EVENTS}`))).toEqual([
      events("mine"),
      events("n1"),
    ]);
  } finally {
    open.mockRestore();
  }
});

it("shows nothing received once the peer has been silent too long", async () => {
  now = "2026-09-06T11:00:01.000Z";
  expect(idsOf(await get("/features?kind=measurement_site"))).toEqual([]);
  expect(idsOf(await get("/observations/latest?property=traffic.speed"))).toEqual([]);
  expect(idsOf(await get("/offers"))).toEqual([]);
});
