import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import type { LookupFn } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { ensureObservationPartitions, retentionClasses } from "@openconditions/storage";
import type postgres from "postgres";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { decode } from "../importers/decode.js";
import { laneLayout } from "../importers/lanes.js";
import type { ImporterRunner } from "../importers/runner.js";
import { WorkTurn } from "../importers/work-turn.js";
import { clearReferenceCaches } from "../pipeline/reference.js";
import type { RunDeps } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { testImporters } from "./helpers/importers.js";
import { useTestSql } from "./helpers/integration-sql.js";

let sql: postgres.Sql;
useTestSql(
  (client) => {
    sql = client;
  },
  { max: 2 },
);

const fixture = (name: string) =>
  readFileSync(
    new URL(
      `../../../../packages/roads/src/__tests__/fixtures/ndw-travel-times/${name}`,
      import.meta.url,
    ),
    "utf8",
  );
const ROUTES = fixture("routes.xml");
const READINGS = fixture("readings.xml");
const FAST = "RWS08_VZP_001";
const CITY = "ABM01_1084_1086";
const feed = repoFeed("nl-ndw-traveltimes");
const lookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

interface Documents {
  routes?: string;
  readings?: string;
}

const serve = (routes: string, readings: string) =>
  (async (url: string | URL | Request) =>
    new Response(
      new Uint8Array(gzipSync(String(url) === feed.endpoints["sites"]?.url ? routes : readings)),
    )) as typeof fetch;

/** One poll, `minutes` after the captured publication, of documents as the publisher would then serve them. */
function poll(
  minutes: number,
  { routes = ROUTES, readings = READINGS, ...deps }: Documents & Partial<RunDeps> = {},
) {
  const shifted = (time: string) => new Date(Date.parse(time) + minutes * 60_000).toISOString();
  const later = readings
    .replaceAll("2026-12-29T19:26:00Z", shifted("2026-12-29T19:26:00Z").replace(".000Z", "Z"))
    .replaceAll("2026-12-29T19:27:00.000453934Z", shifted("2026-12-29T19:27:00Z"));
  return runSource(feed, {
    sql,
    fetch: serve(routes, later),
    now: () => shifted("2026-12-29T19:28:37Z"),
    lookup,
    ...deps,
  });
}

/** `xml` with `change` applied to one site of it. */
const edit = (xml: string, id: string, change: (site: string) => string) =>
  xml
    .split("\n")
    .map((line) => (line.includes(`id="${id}"`) ? change(line) : line))
    .join("\n");

async function latest(id: string) {
  const [row] = await sql`
    SELECT l.value_num, l.reading->'result'->>'type' AS result, l.reading->'measurement' AS measurement,
      l.reading #>> '{provenance,recordVersion}' AS revision, l.effective_from, l.effective_until
      FROM conditions.observation_latest l
     WHERE l.feature_id = ${`oc:feature:${feed.id}:${id}`} AND l.property = 'traffic.travel_time'`;
  return row;
}

async function route(id: string) {
  const [row] = await sql`
    SELECT kind, tombstone_reason, revision, record->'details' AS details, record->'provenance' AS provenance,
      ST_GeometryType(geom) AS geometry
      FROM conditions.feature WHERE id = ${`oc:feature:${feed.id}:${id}`}`;
  return row;
}

afterEach(() => vi.useRealTimers());
beforeEach(async () => {
  clearReferenceCaches();
  // A fresh inventory starts with its own rolling series counts.
  await sql`TRUNCATE conditions.observation_latest, conditions.observation_turnover,
    conditions.feature, conditions.source_status, conditions.source_endpoint CASCADE`;
});

describe("the NDW travel time feed", () => {
  it("stores each route once and its journey time with the publisher's evidence", async () => {
    expect((await poll(0)).error).toBeUndefined();
    expect(await latest(FAST)).toMatchObject({
      value_num: 23.347067,
      result: "quantity",
      revision: "61",
      effective_from: new Date("2026-12-29T19:26:00Z"),
      effective_until: new Date("2026-12-29T19:27:00Z"),
      measurement: {
        method: "reconstituted",
        expected: { value: 24.114155, unit: "s" },
        availabilityPct: 100,
        coveragePct: 100,
        timelinessPct: 99.676636,
      },
    });
    expect(await route(FAST)).toMatchObject({
      kind: "travel_time_route",
      geometry: "ST_LineString",
      details: { length: { value: 770.319, unit: "m" }, equipment: "probe" },
      provenance: { recordVersion: "61", attribution: { license: "CC0-1.0" } },
    });
    expect((await poll(5)).error).toBeUndefined();
    expect(await route(FAST)).toMatchObject({ revision: 1 });
    const [counts] = await sql`
      SELECT (SELECT count(*)::int FROM conditions.feature) AS routes,
        (SELECT count(*)::int FROM conditions.observation_latest) AS series,
        (SELECT count(*)::int FROM conditions.observation) AS history`;
    expect(counts).toEqual({ routes: 5, series: 5, history: 0 });
  });

  it("replaces a time with unknown as soon as the publisher has none", async () => {
    expect((await poll(0)).error).toBeUndefined();
    const readings = edit(READINGS, FAST, (s) =>
      s.replace("<roa:duration>23.347067", "<roa:duration>-1.0"),
    );
    expect((await poll(5, { readings })).error).toBeUndefined();
    expect(await latest(FAST)).toMatchObject({
      value_num: null,
      result: "unknown",
      measurement: null,
      effective_from: new Date("2026-12-29T19:31:00Z"),
    });
    expect(await latest(CITY)).toMatchObject({ value_num: 25.521532 });
    // The next good reading is taken up again.
    expect((await poll(10)).error).toBeUndefined();
    expect(await latest(FAST)).toMatchObject({ value_num: 23.347067, result: "quantity" });
  });

  it("withdraws a time of a revision it cannot place until the table catches up", async () => {
    expect((await poll(0)).error).toBeUndefined();
    const revised = (xml: string) =>
      edit(xml, FAST, (s) => s.replace('version="61"', 'version="62"'));
    const readings = revised(READINGS);
    expect(await poll(5, { readings })).toMatchObject({ skipped: { no_geometry: 1 } });
    expect(await latest(FAST)).toMatchObject({ result: "unknown", revision: "61" });

    clearReferenceCaches();
    expect((await poll(10, { readings, routes: revised(ROUTES) })).error).toBeUndefined();
    expect(await latest(FAST)).toMatchObject({ value_num: 23.347067, revision: "62" });
    expect(await route(FAST)).toMatchObject({ revision: 2 });
  });

  it("loads the table again before its cadence is up when a poll finds it outdated", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-29T19:28:37Z") });
    const revised = (xml: string) =>
      edit(xml, FAST, (s) => s.replace('version="61"', 'version="62"'));
    const later = { routes: revised(ROUTES), readings: revised(READINGS) };
    expect((await poll(0)).error).toBeUndefined();
    expect((await poll(5, later)).error).toBeUndefined();
    expect(await latest(FAST)).toMatchObject({ result: "unknown" });
    vi.setSystemTime(new Date("2026-12-29T19:44:00Z"));
    expect((await poll(15, later)).error).toBeUndefined();
    expect(await latest(FAST)).toMatchObject({ value_num: 23.347067, revision: "62" });
  });

  it("withdraws a route the table no longer defines", async () => {
    expect((await poll(0)).error).toBeUndefined();
    const without = (xml: string) =>
      xml
        .split("\n")
        .filter((line) => !line.includes(`id="${FAST}"`))
        .join("\n");
    clearReferenceCaches();
    expect((await poll(5, { routes: without(ROUTES), readings: without(READINGS) })).error).toBe(
      undefined,
    );
    expect(await route(FAST)).toMatchObject({ tombstone_reason: "withdrawn" });
    expect(await route(CITY)).toMatchObject({ tombstone_reason: null });
  });

  it.each([
    ["breaks off", READINGS.slice(0, READINGS.length / 2)],
    [
      "states no route",
      READINGS.replace(/<roa:siteMeasurements>[\s\S]*<\/roa:siteMeasurements>/, ""),
    ],
    [
      "does not say when it was published",
      READINGS.replace(/<com:publicationTime>.*?<\/com:publicationTime>/, ""),
    ],
  ])("keeps the last publication when a document %s", async (_what, readings) => {
    expect((await poll(0)).error).toBeUndefined();
    const result = await poll(5, { readings });
    expect(result.error).toBeDefined();
    expect(await latest(FAST)).toMatchObject({ value_num: 23.347067, result: "quantity" });
    expect(await latest(CITY)).toMatchObject({ value_num: 25.521532 });
    expect(await route(FAST)).toMatchObject({ tombstone_reason: null });
  });
});

/** The readers of the checkout, on any host: the reference stands in for a native one. */
const readers = testImporters();
afterAll(() => readers.close());

describe("a streamed feed among large work", () => {
  const flow = repoFeed("nl-ndw-flow");
  const flowFixture = (name: string) =>
    readFileSync(
      new URL(
        `../../../../packages/roads/src/__tests__/fixtures/ndw-flow-v3/${name}`,
        import.meta.url,
      ),
    );
  /** The other large NDW feed, polled with the documents of its own fixture. */
  const pollFlow = (deps: Partial<RunDeps>) =>
    runSource(flow, {
      sql,
      fetch: (async (url: string) =>
        new Response(
          new Uint8Array(
            gzipSync(
              flowFixture(url === flow.endpoints["sites"]?.url ? "sites.xml" : "measurements.xml"),
            ),
          ),
        )) as unknown as typeof fetch,
      now: () => "2026-10-16T09:56:00.000Z",
      lookup,
      importers: readers,
      ...deps,
    });
  const written = async (source: string) =>
    (await sql`SELECT FROM conditions.observation_latest WHERE source_id = ${source}`).length;
  const settled = () => new Promise((resolve) => setTimeout(resolve, 300));
  /** Readers to whom a job of `bytes` is a large one. */
  const readersOf = (bytes: number) => {
    const heapMb = (bytes * 16) / (1024 * 1024);
    const layout = { ...laneLayout(2048), small: { children: 1, active: 1, heapMb } };
    const own = testImporters({ layout });
    onTestFinished(() => own.close());
    return own;
  };
  /** Another register, decoded and not written yet: what returns ends its turn. */
  const register = async (own: ImporterRunner) => {
    const turn = new WorkTurn("a register");
    const body = Readable.from([flowFixture("sites.xml")]);
    await decode(own, {
      feed: flow,
      mode: "reference",
      facts: { fetchedAt: "2026-10-16T09:56:00.000Z" },
      table: { role: "sites", decoder: flow.endpoints["sites"]!.decoder! },
      document: { body, bytes: 1e9, gzip: false, url: "https://example.test/sites.xml" },
      turn,
    });
    return () => turn.end();
  };

  it("decodes and writes one large document at a time, and small ones at once", async () => {
    await ensureObservationPartitions(sql, {
      classes: retentionClasses(productionRegistry()),
      now: new Date("2026-10-16T09:56:00Z"),
    });
    // The fixtures decode to 7 and 26 kB: to these readers both are large.
    const own = readersOf(5000);
    const begun: { slot: string; written: number }[] = [];
    const watched: ImporterRunner = {
      ...own,
      async run(artifact, request) {
        const answer = await own.run(artifact, request);
        const { invoke } = request;
        if (invoke.type === "invoke" && invoke.operation === "decode" && invoke.mode === "stream") {
          const stored = (await written(feed.id)) + (await written(flow.id));
          begun.push({ slot: invoke.slot, written: stored });
        }
        return answer;
      },
    };
    const release = await register(own);
    const times = poll(0, { importers: watched });
    const speeds = pollFlow({ importers: watched });
    await settled();
    // Neither is decoded beside the register whose records are still to be written.
    expect([begun, await written(feed.id), await written(flow.id)]).toEqual([[], 0, 0]);

    release();
    expect((await times).error).toBeUndefined();
    expect((await speeds).error).toBeUndefined();
    expect(begun).toHaveLength(2);
    expect(begun[0]?.written).toBe(0);
    // The second was decoded after the first one's records were committed.
    expect(begun[1]?.written).toBeGreaterThan(0);

    // A streamed feed whose document is small does not queue behind a large one.
    const roomy = readersOf(1_000_000);
    const end = await register(roomy);
    expect((await poll(1, { importers: roomy })).error).toBeUndefined();
    end();
  });

  it("sizes a document by what it decodes to and dates it by its download", async () => {
    let clock = Date.parse("2026-12-29T19:28:37Z");
    const seen: number[] = [];
    const result = await poll(0, {
      now: () => new Date(clock).toISOString(),
      fetch: serve(ROUTES, READINGS),
      importers: {
        ...readers,
        run(artifact, request) {
          const { invoke } = request;
          if (invoke.operation === "decode" && invoke.mode === "stream") {
            const table = invoke.inputs.find(({ use }) => use === "reference");
            seen.push(request.bytes - 8 * (table?.delivery === "held" ? table.bytes : 0));
            // It waits for 20 minutes. The minute it states is no less current for that.
            clock += 20 * 60_000;
          }
          return readers.run(artifact, request);
        },
      },
    });
    expect(result.error).toBeUndefined();
    expect(seen).toEqual([Buffer.byteLength(READINGS)]);
    const [row] = await sql`
      SELECT record #>> '{freshness,fetchedAt}' AS fetched_at FROM conditions.feature
       WHERE id = ${`oc:feature:${feed.id}:${FAST}`}`;
    expect(row).toEqual({ fetched_at: "2026-12-29T19:28:37.000Z" });
    expect(await latest(FAST)).toMatchObject({ value_num: 23.347067 });
  });

  it("dates a document by its own request when the table took long to load", async () => {
    // The poll begins at 19:24. Its table takes until 19:28, and the readings are of 19:27.
    let clock = Date.parse("2026-12-29T19:24:00Z");
    const result = await poll(0, {
      now: () => new Date(clock).toISOString(),
      fetch: (async (url: string) => {
        const table = url === feed.endpoints["sites"]?.url;
        if (table) clock = Date.parse("2026-12-29T19:28:00Z");
        return new Response(new Uint8Array(gzipSync(table ? ROUTES : READINGS)));
      }) as unknown as typeof fetch,
    });
    expect(result.error).toBeUndefined();
    expect(await latest(FAST)).toMatchObject({ value_num: 23.347067 });
  });
});
