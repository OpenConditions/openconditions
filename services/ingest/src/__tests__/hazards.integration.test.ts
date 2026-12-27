import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { runMigrations, SecretsKey } from "@openconditions/core/server";
import { readOutbox } from "@openconditions/federation";
import {
  type CatalogFeed,
  type LookupFn,
  type OAuthGrants,
  unzipEntries,
} from "@openconditions/ingest-framework";
import {
  ensureObservationPartitions,
  retentionClasses,
  sweepRecords,
  syncSources,
} from "@openconditions/storage";
import { ensurePostgis, TEST_SECRETS_KEY, type TestDatabase } from "@openconditions/test-database";
import {
  assertPostgisProfile,
  POSTGIS_IMAGES,
  postgisProfile,
} from "@openconditions/test-database/profile";
import Fastify, { type FastifyInstance } from "fastify";
import postgres from "postgres";
import { GenericContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { formatOf } from "../domains.js";
import { createOAuthGrants, pgOAuthGrantStore } from "../oauth-grants.js";
import { createParseProcess, type ParseProcess } from "../pipeline/parse-process.js";
import { publishSituations, stampAttribution } from "../pipeline/publish.js";
import { createRoleState, type RunResult, runSource } from "../pipeline/run.js";
import { createRawArchive, type RawArchive } from "../raw/archive.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";
import { malformedInfo, revisionCycle } from "./helpers/nsw-rfs.js";
import { registry } from "./helpers/situations.js";

/**
 * The hazards feeds of the repo catalogue, polled through the pipeline over
 * stub upstreams that serve the hazards package's captures, and read back
 * through the API: alerts that leave when their publisher drops them, zone
 * shapes fetched once, a restricted source served only to the operator,
 * fire pixels written once and swept on expiry, earthquakes read by time
 * window, smoke that outlives its image sequence.
 */

type Rec = Record<string, unknown>;

const FIXTURES = join(import.meta.dirname, "../../../../packages/hazards/src/__tests__/fixtures");
const fixture = (name: string) => readFileSync(join(FIXTURES, name));
const fixtureText = (name: string) => fixture(name).toString("utf8");

const secretsKey = SecretsKey.parse(TEST_SECRETS_KEY);
const TOKEN = "operator-token-of-the-hazards-pipeline-suite";
const OPERATOR = { authorization: `Bearer ${TOKEN}` };

/** The clock the polls and the API read; each case sets it to when its captures were current. */
let clock = "2026-10-08T21:10:00.000Z";
const later = (iso: string, sec: number) => new Date(Date.parse(iso) + sec * 1000).toISOString();

const fakeLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

let db: TestDatabase;
let sql: postgres.Sql;
let app: FastifyInstance;

const apiSources = [...REPO_CATALOG.sources];
const HAZARDS = REPO_CATALOG.feeds.filter((feed) => feed.domain === "hazards");

// Outbox visibility depends on the server-wide xmin, not just this database.
// Keep other suites' transactions outside this fixture's federation horizon.
async function startHazardsDatabase(): Promise<TestDatabase> {
  const profile = postgisProfile();
  const container = await new GenericContainer(POSTGIS_IMAGES[profile])
    .withEnvironment({
      POSTGRES_DB: "conditions_test",
      POSTGRES_USER: "oc",
      POSTGRES_PASSWORD: "oc",
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  const url = `postgres://oc:oc@${container.getHost()}:${container.getMappedPort(5432)}/conditions_test`;
  const sql = postgres(url, { max: 4, onnotice: () => {} });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await sql.end();
    } finally {
      await container.stop();
    }
  };
  try {
    await assertPostgisProfile(sql, profile, {
      fixture: "hazards.integration.test.ts",
      containerId: container.getId(),
    });
    await ensurePostgis(url);
    await runMigrations(url);
    return { sql, url, close };
  } catch (error) {
    await close();
    throw error;
  }
}

beforeAll(async () => {
  db = await startHazardsDatabase();
  try {
    sql = db.sql;
    await ensureObservationPartitions(sql, {
      classes: retentionClasses(registry),
      now: new Date("2026-10-07T03:00:00Z"),
    });
    await syncSources(
      sql,
      HAZARDS.map((feed) => ({ ...feed })),
    );
    app = Fastify();
    registerScope(app, TOKEN);
    registerApiRoutes(app, sql, {
      registry,
      now: () => new Date(clock),
      catalog: { sources: apiSources },
    });
    await app.ready();
  } catch (error) {
    try {
      await app?.close();
    } finally {
      await db.close();
    }
    throw error;
  }
}, 180_000);

afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await db?.close();
  }
}, 30_000);

/**
 * A feed of the catalogue polled over `serve`, which answers each request;
 * `requested` lists them. A feed reading an OAuth2 grant reads it from `grants`.
 */
function harness(
  id: string,
  serve: (url: string, init?: RequestInit) => Response | Promise<Response>,
  grants?: OAuthGrants,
  raw?: RawArchive,
) {
  const feed: CatalogFeed = { ...repoFeed(id) };
  const roles = createRoleState();
  const requested: string[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url instanceof Request ? url.url : url);
    requested.push(href);
    return serve(href, init);
  }) as typeof globalThis.fetch;
  const poll = (at: string, parseProcess?: ParseProcess): Promise<RunResult> => {
    clock = at;
    return runSource(feed, {
      sql,
      fetch,
      now: () => at,
      lookup: fakeLookup,
      model: { registry, instanceId: "test.local" },
      roles,
      parseProcess,
      ...(raw ? { raw } : {}),
      ...(grants ? { grants } : {}),
    });
  };
  const live = async () =>
    (
      await sql<{ id: string }[]>`
        SELECT id FROM conditions.situation
         WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
    ).map((r) => r.id);
  return { feed, roles, requested, poll, live };
}

const notFound = () =>
  new Response(fixture("nws-zone-fire-AKZ801-404.json"), {
    status: 404,
    headers: { "content-type": "application/problem+json" },
  });

async function get(url: string, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: "GET", url, headers });
  expect(res.statusCode).toBe(200);
  return res.json() as Rec;
}

const ids = (body: Rec) => (body["records"] as Rec[]).map((r) => String(r["id"]));

/** A zip of stored entries, as DWD's status zip holds its CAP files. */
function storedZip(entries: readonly { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, entry.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Every entry of the outbox: a page ends early for its size, so one page is not all of it. */
async function readWholeOutbox(sql: postgres.Sql, now: string) {
  const orderedItems: Awaited<ReturnType<typeof readOutbox>>["orderedItems"] = [];
  let after: string | undefined;
  for (;;) {
    const page = await readOutbox(sql, { limit: 500, now, ...(after ? { after } : {}) });
    orderedItems.push(...page.orderedItems);
    if (page.next === undefined) return { orderedItems, withheld: page.withheld };
    after = page.highWaterMark;
  }
}

describe("hazards alerts through the pipeline", () => {
  it("us-nws-alerts: zones are fetched once, and a zone-only watch is read by its state's box", async () => {
    const zones: Record<string, string> = {
      "forecast/FLZ019": "nws-zone-forecast-FLZ019.json",
      "county/FLC079": "nws-zone-county-FLC079.json",
      "forecast/PKZ662": "nws-zone-forecast-PKZ662.json",
    };
    const nws = harness("us-nws-alerts", (url) => {
      if (url === "https://api.weather.gov/alerts/active?status=actual") {
        return new Response(fixture("nws-alerts-active.json"));
      }
      const zone = url.replace("https://api.weather.gov/zones/", "");
      return zones[zone] === undefined ? notFound() : new Response(fixture(zones[zone]));
    });
    const zoneRequests = () => nws.requested.filter((u) => u.includes("/zones/"));
    const T = "2026-10-08T21:10:00.000Z";
    const first = await nws.poll(T);
    expect(first.error).toBeUndefined();
    const asked = zoneRequests();
    // The alerts name two of the captured zones; every other zone answers 404.
    const answered = [
      "https://api.weather.gov/zones/forecast/FLZ019",
      "https://api.weather.gov/zones/forecast/PKZ662",
    ];
    expect(asked).toEqual(expect.arrayContaining(answered));

    const second = await nws.poll(later(T, 120));
    expect(second.error).toBeUndefined();
    // Both polls listed the alerts; the second asked no zone that answered again,
    // only the dead ones, whose answer is not kept.
    expect(nws.requested.filter((u) => u.includes("/alerts/"))).toHaveLength(2);
    const again = zoneRequests().slice(asked.length);
    expect(again.filter((u) => answered.includes(u))).toEqual([]);
    expect(again.length).toBe(asked.length - 2);

    const florida = await get("/situations?domain=hazards&kind=alert&bbox=-87.7,24.4,-79.9,31.1");
    const watch = (florida["records"] as Rec[]).find((r) =>
      String(r["id"]).endsWith("8a5c453d4cdae9049a16ae28.001.1"),
    );
    expect(watch).toBeDefined();
    expect(watch!["location"]).toMatchObject({
      geometryOrigin: "derived",
      geometry: { type: expect.stringMatching(/Polygon$/) },
    });
    // The air quality alert's only zone answered 404: it is stored with its
    // geocodes and no shape, so no box read returns it.
    const everywhere = await get("/situations?domain=hazards&kind=alert");
    const air = (everywhere["records"] as Rec[]).find((r) =>
      String(r["id"]).endsWith("337ba839a0526eeac1b8115b.001.1"),
    );
    expect(air!["location"]).toMatchObject({
      geometry: null,
      extent: "area",
      admin: {
        country: "US",
        geocodes: expect.arrayContaining([{ scheme: "ugc", code: "AZC013" }]),
      },
    });
    expect(ids(florida)).not.toContain(air!["id"]);
    // The `Test` message the stub let through is no alert.
    expect((await nws.live()).some((id) => id.includes("KEEPALIVE"))).toBe(false);
  }, 60_000);

  it("de-dwd-alerts: a warning missing from the next status zip is withdrawn", async () => {
    const entries = unzipEntries(fixture("dwd-stat-mul.zip"), {
      maxEntries: 10,
      maxBytes: 1 << 20,
    });
    const gusts = entries.find((e) => e.name.includes(".1791478140000."))!;
    let zip = storedZip(entries);
    const dwd = harness("de-dwd-alerts", () => new Response(new Uint8Array(zip)));
    const T = "2026-10-08T22:00:00.000Z";
    expect((await dwd.poll(T)).error).toBeUndefined();
    // The update replaces the warning it references: two situations, the gusts warning one of them.
    const before = await dwd.live();
    expect(before).toHaveLength(2);
    expect(before.filter((id) => id.includes(".1791478140000."))).toHaveLength(1);

    zip = storedZip(entries.filter((e) => e !== gusts));
    const result = await dwd.poll(later(T, 300));
    expect(result.error).toBeUndefined();
    expect(result.deleted).toBe(1);
    const after = await dwd.live();
    expect(after).toHaveLength(1);
    expect(after.some((id) => id.includes(".1791478140000."))).toBe(false);
  }, 60_000);

  it("de-dwd-alerts: a coast warning named by warn cell only is drawn with DWD's coast areas", async () => {
    const zip = storedZip([
      { name: "coast.MUL.xml", data: fixture("dwd-coast-strong-wind-mul.xml") },
    ]);
    const dwd = harness("de-dwd-alerts", (url) => {
      if (url.includes("typeNames=dwd:Warngebiete_Kueste")) {
        return new Response(fixture("dwd-areas-coast.json"));
      }
      if (url.includes("typeNames=dwd:Warngebiete_Binnenseen")) {
        return new Response(fixture("dwd-areas-lakes.json"));
      }
      return new Response(new Uint8Array(zip));
    });
    expect((await dwd.poll("2026-10-09T15:00:00.000Z")).error).toBeUndefined();
    const [id] = await dwd.live();
    const [row] = await sql<{ record: Rec }[]>`
      SELECT record FROM conditions.situation WHERE id = ${id!}`;
    expect(row!.record["location"]).toMatchObject({ geometryOrigin: "derived" });
    expect(dwd.requested.filter((u) => u.startsWith("https://maps.dwd.de/"))).toHaveLength(2);
  }, 60_000);

  it("de-dwd-alerts: a status zip whose every message is rejected keeps the last publication", async () => {
    const entries = unzipEntries(fixture("dwd-stat-mul.zip"), {
      maxEntries: 10,
      maxBytes: 1 << 20,
    });
    const dwd = harness("de-dwd-alerts", () => new Response(new Uint8Array(zip)));
    let zip = storedZip(entries);
    const T = "2026-10-08T22:30:00.000Z";
    expect((await dwd.poll(T)).error).toBeUndefined();
    const before = await dwd.live();
    expect(before).toHaveLength(2);

    // Every message reads, but none carries a usable issue time: each is rejected.
    const unusable = entries.map((e) => ({
      name: e.name,
      data: Buffer.from(
        e.data.toString("utf8").replace(/<sent>[^<]*<\/sent>/, "<sent>unknown</sent>"),
      ),
    }));
    zip = storedZip(unusable);
    const result = await dwd.poll(later(T, 300));
    expect(result.outcome).toBe("failed");
    expect(result.error).toMatch(/rejected/);
    expect(result.rejected).toBe(3);
    expect(await dwd.live()).toEqual(before);
  }, 60_000);

  it("de-dwd-alerts: one bad message beside messages that end by design keeps the last publication", async () => {
    const entries = unzipEntries(fixture("dwd-stat-mul.zip"), {
      maxEntries: 10,
      maxBytes: 1 << 20,
    });
    const dwd = harness("de-dwd-alerts", () => new Response(new Uint8Array(zip)));
    let zip = storedZip(entries);
    const T = "2026-10-08T22:45:00.000Z";
    expect((await dwd.poll(T)).error).toBeUndefined();
    const before = await dwd.live();
    expect(before).toHaveLength(2);

    // Two exercises (terminal) and one message without a usable issue time
    // (rejected): nothing was kept, so the poll says nothing about what is current.
    const [first, ...rest] = entries;
    const changed = (e: { name: string; data: Buffer }, from: RegExp, to: string) => ({
      name: e.name,
      data: Buffer.from(e.data.toString("utf8").replace(from, to)),
    });
    zip = storedZip([
      changed(first!, /<sent>[^<]*<\/sent>/, "<sent>unknown</sent>"),
      ...rest.map((e) => changed(e, /<status>[^<]*<\/status>/, "<status>Exercise</status>")),
    ]);
    const result = await dwd.poll(later(T, 300));
    expect(result.outcome).toBe("failed");
    expect(result.error).toMatch(/rejected/);
    expect(result.rejected).toBe(1);
    expect(await dwd.live()).toEqual(before);
  }, 60_000);

  /** The captured Datamart day of 2026-10-08; `today` replaces its day listing. The other days do not exist (404). */
  function ecccHarness(today: () => string) {
    const root = "https://dd.weather.gc.ca/20261008/WXO-DD/alerts/cap/20261008/";
    const listing = (name: string) =>
      new Response(fixture(`eccc-datamart/${name}`), { headers: { "content-type": "text/html" } });
    return harness("ca-eccc-alerts", (url) => {
      if (url === root) return new Response(today(), { headers: { "content-type": "text/html" } });
      if (url === `${root}CWTO/`) return listing("office.txt");
      if (url === `${root}CWTO/18/`) return listing("hour-18.txt");
      if (url === `${root}CWTO/19/`) return listing("hour-19.txt");
      const file = url.slice(url.lastIndexOf("/") + 1);
      return file.endsWith(".cap") ? new Response(fixture(`eccc-datamart/${file}`)) : notFound();
    });
  }

  const ECCC_CHAIN = [
    "oc:situation:ca-eccc-alerts:urn:oid:2.49.0.1.124.1129882422.2026",
    "oc:situation:ca-eccc-alerts:urn:oid:2.49.0.1.124.1129882422.2026#2",
  ];

  it("ca-eccc-alerts: a Datamart walk whose every message expired publishes zero alerts", async () => {
    const eccc = ecccHarness(() => fixtureText("eccc-datamart/day.txt"));
    const T = "2026-10-08T22:00:00.000Z";
    expect((await eccc.poll(T)).error).toBeUndefined();
    // Three messages of one chain: the latest stands for the warning, one
    // situation per hazard it warns of.
    expect(await eccc.live()).toEqual(ECCC_CHAIN);
    // The days walked: the day before yesterday, yesterday and today.
    expect(eccc.requested.filter((u) => /\/cap\/\d{8}\/$/.test(u))).toEqual([
      "https://dd.weather.gc.ca/20261006/WXO-DD/alerts/cap/20261006/",
      "https://dd.weather.gc.ca/20261007/WXO-DD/alerts/cap/20261007/",
      "https://dd.weather.gc.ca/20261008/WXO-DD/alerts/cap/20261008/",
    ]);

    // The chain's last hazard expires at 22:58:31.
    const quiet = await eccc.poll("2026-10-08T23:00:00.000Z");
    expect(quiet.error).toBeUndefined();
    expect(quiet.outcome).toBe("complete_empty");
    expect(quiet.deleted).toBe(2);
    expect(await eccc.live()).toEqual([]);
  }, 60_000);

  it("ca-eccc-alerts: a day listing answered by a page without links keeps the last publication", async () => {
    // Constructed: a maintenance page at HTTP 200 where the day's listing was.
    let today = fixtureText("eccc-datamart/day.txt");
    const eccc = ecccHarness(() => today);
    const T = "2026-10-08T22:00:00.000Z";
    expect((await eccc.poll(T)).error).toBeUndefined();
    expect(await eccc.live()).toEqual(ECCC_CHAIN);

    today = "<html><body><h1>Maintenance</h1><p>Back soon.</p></body></html>";
    const blank = await eccc.poll(later(T, 120));
    expect(blank.deleted ?? 0).toBe(0);
    expect(await eccc.live()).toEqual(ECCC_CHAIN);
  }, 60_000);

  it("eu-meteoalarm-alerts: served in the public scope, a NUTS3 area drawn through the aliases, its notice listed", async () => {
    const meteoalarm = harness("eu-meteoalarm-alerts", (url) => {
      if (url.endsWith("/feeds-switzerland")) {
        return new Response(fixture("meteoalarm-switzerland.json"));
      }
      if (url.endsWith("/feeds-france")) return new Response(fixture("meteoalarm-france.json"));
      if (url.includes("/api/v1/warnings/")) return new Response('{"warnings":[]}');
      return new Response(fixture("meteoalarm-geocodes.json"));
    });
    const T = "2026-10-08T15:00:00.000Z";
    expect((await meteoalarm.poll(T)).error).toBeUndefined();
    const stored = await meteoalarm.live();
    expect(stored.length).toBeGreaterThan(0);

    const ofMeteoAlarm = (body: Rec) =>
      (body["records"] as Rec[]).filter((r) =>
        String(r["id"]).startsWith("oc:situation:eu-meteoalarm-alerts:"),
      );
    const served = ofMeteoAlarm(await get("/situations?domain=hazards&kind=alert&limit=200"));
    expect(served.map((r) => String(r["id"])).sort()).toEqual(stored);
    const pyrenees = served.find((r) => String(r["id"]).endsWith(".082021"));
    expect(pyrenees?.["location"]).toMatchObject({ geometryOrigin: "derived" });

    const sources = (await get("/sources"))["sources"] as Rec[];
    expect(sources.find((s) => s["id"] === "eu-meteoalarm-alerts")).toMatchObject({
      restricted: false,
      format: "meteoalarm",
      notice:
        "Time delays between this website and the www.meteoalarm.org website are possible. For the most up-to-date awareness information as published by the participating National Meteorological and Hydrological Services, please refer to www.meteoalarm.org.",
    });
  }, 60_000);

  it("eu-meteoalarm-alerts: one country down costs that country only, once its held answer outlives two minutes", async () => {
    let franceDown = false;
    const meteoalarm = harness("eu-meteoalarm-alerts", (url) => {
      if (url.endsWith("/feeds-switzerland")) {
        return new Response(fixture("meteoalarm-switzerland.json"));
      }
      if (url.endsWith("/feeds-france")) {
        return franceDown
          ? new Response("upstream error", { status: 503 })
          : new Response(fixture("meteoalarm-france.json"));
      }
      if (url.includes("/api/v1/warnings/")) return new Response('{"warnings":[]}');
      return new Response(fixture("meteoalarm-geocodes.json"));
    });
    const country = (id: string) =>
      id.includes(".0.FR.") ? "FR" : id.includes(".CH.") ? "CH" : "?";
    /** The countries the operator reads at the clock. */
    const served = async () =>
      [
        ...new Set(
          ids(await get("/situations?domain=hazards&kind=alert&limit=200", OPERATOR))
            .filter((id) => id.startsWith("oc:situation:eu-meteoalarm-alerts:"))
            .map(country),
        ),
      ].sort();
    const T = "2026-10-08T15:00:00.000Z";
    expect((await meteoalarm.poll(T)).error).toBeUndefined();
    expect(await served()).toEqual(["CH", "FR"]);

    franceDown = true;
    // France's answer of T stands in while it is no older than 120 s.
    const held = await meteoalarm.poll(later(T, 120));
    expect(held.error).toBeUndefined();
    expect(await served()).toEqual(["CH", "FR"]);
    // Past that France contributes nothing; Switzerland still publishes.
    const gone = await meteoalarm.poll(later(T, 240));
    expect(gone.error).toBeUndefined();
    expect(gone.deleted).toBeGreaterThan(0);
    expect(await served()).toEqual(["CH"]);
    expect((await meteoalarm.poll(later(T, 360))).error).toBeUndefined();
    // France's last warnings, read at T + 120 s, expired at T + 300 s at the latest.
    clock = later(T, 400);
    expect(await served()).toEqual(["CH"]);
    expect((await meteoalarm.live()).every((id) => country(id) === "CH")).toBe(true);
  }, 60_000);

  it("eu-meteoalarm-alerts: every country down stands in per country, never with an older country's answer", async () => {
    let franceDown = false;
    let allDown = false;
    const meteoalarm = harness("eu-meteoalarm-alerts", (url) => {
      if (url.includes("/api/v1/warnings/") && allDown) {
        return new Response("upstream error", { status: 503 });
      }
      if (url.endsWith("/feeds-switzerland")) {
        return new Response(fixture("meteoalarm-switzerland.json"));
      }
      if (url.endsWith("/feeds-france")) {
        return franceDown
          ? new Response("upstream error", { status: 503 })
          : new Response(fixture("meteoalarm-france.json"));
      }
      if (url.includes("/api/v1/warnings/")) return new Response('{"warnings":[]}');
      return new Response(fixture("meteoalarm-geocodes.json"));
    });
    const countries = async () =>
      [
        ...new Set(
          (await meteoalarm.live()).map((id) =>
            id.includes(".0.FR.") ? "FR" : id.includes(".CH.") ? "CH" : "?",
          ),
        ),
      ].sort();
    const T = "2026-10-08T15:00:00.000Z";
    expect((await meteoalarm.poll(T)).error).toBeUndefined();
    expect(await countries()).toEqual(["CH", "FR"]);

    // France's answer of T stands in at T + 120 s.
    franceDown = true;
    expect((await meteoalarm.poll(later(T, 120))).error).toBeUndefined();
    expect(await countries()).toEqual(["CH", "FR"]);

    // Every country fails while the geocode file falls due, so the poll still
    // publishes: Switzerland's answer of T + 120 s stands in, France's of T is
    // too old to.
    allDown = true;
    delete meteoalarm.roles.lastFetchedAt["geocodes"];
    const outage = await meteoalarm.poll(later(T, 240));
    expect(outage.error).toBeUndefined();
    expect(await countries()).toEqual(["CH"]);
  }, 60_000);
});

describe("hazards fires, quakes and smoke through the pipeline", () => {
  it("nasa-firms-viirs-fires: the same file twice writes each pixel once, and the sweep ends them", async () => {
    const files: Record<string, string> = {
      "J2_VIIRS_C2_Global_24h.csv": "firms-viirs-n21.csv",
      "J1_VIIRS_C2_Global_24h.csv": "firms-viirs-n20.csv",
    };
    const firms = harness("nasa-firms-viirs-fires", (url) => {
      const name = files[url.slice(url.lastIndexOf("/") + 1)];
      return name === undefined ? notFound() : new Response(fixture(name));
    });
    const source = firms.feed.id;
    const counts = async () => {
      const [row] = await sql<{ series: number; history: number }[]>`
        SELECT (SELECT count(*)::int FROM conditions.observation_latest WHERE source_id = ${source}) AS series,
               (SELECT count(*)::int FROM conditions.observation o
                  JOIN conditions.observation_latest l USING (series_id)
                 WHERE l.source_id = ${source}) AS history`;
      return row!;
    };
    const T = "2026-10-07T03:00:00.000Z";
    expect((await firms.poll(T)).error).toBeUndefined();
    expect(await counts()).toEqual({ series: 7, history: 0 });
    expect((await firms.poll(later(T, 3600))).error).toBeUndefined();
    expect(await counts()).toEqual({ series: 7, history: 0 });

    const grid = await get(
      `/observations/grid?property=fire.frp&bbox=10,-20,20,0&cellDeg=1&since=2026-10-06T00:00:00Z`,
    );
    const cells = grid["cells"] as [number, number, number, number, number][];
    expect(cells.reduce((sum, cell) => sum + cell[2], 0)).toBe(7);
    expect(grid["sources"]).toEqual([source]);

    // 73 hours after the last acquisition every pixel has expired.
    const swept = await sweepRecords(sql, {
      registry,
      instanceId: "test.local",
      now: "2026-10-10T02:01:00.000Z",
      maxAgeSec: 3600,
      historyDays: 90,
    });
    expect(swept.transient).toBe(7);
    expect((await counts()).series).toBe(0);
  }, 60_000);

  it("eumetsat-slstr-fires: without a login the poll names the command; with one, each granule is fetched once", async () => {
    const granules: Record<string, string> = {
      S3B_SL_2_FRP____20261016T191036: "slstr-frp-s3b-night.csv",
      S3B_SL_2_FRP____20261016T190736: "slstr-frp-no-fires.csv",
      S3A_SL_2_FRP____20261016T065423: "slstr-frp-s3a-day.csv",
    };
    const bearers = new Set<string | null>();
    const slstr = harness(
      "eumetsat-slstr-fires",
      (url, init) => {
        bearers.add(new Headers(init?.headers).get("authorization"));
        if (url.startsWith("https://api.eumetsat.int/data/search-products/2.0.0/os?")) {
          return new Response(fixture("slstr-frp-granules.json"), {
            headers: { "content-type": "application/json" },
          });
        }
        const granule = Object.keys(granules).find((id) => url.includes(`/products/${id}_`));
        return granule === undefined
          ? notFound()
          : new Response(fixture(granules[granule]!), { headers: { "content-type": "text/csv" } });
      },
      createOAuthGrants(sql, secretsKey, () => Date.parse(clock)),
    );
    const source = slstr.feed.id;
    const T = "2026-10-16T21:00:00.000Z";
    await ensureObservationPartitions(sql, {
      classes: retentionClasses(registry),
      now: new Date(T),
    });

    const missing = await slstr.poll(T);
    expect(missing.error).toContain(
      'OAuth2 grant eumetsat has no stored login: log in with "node dist/feed-auth.js login eumetsat" in the ingest container',
    );
    expect(slstr.requested).toEqual([]);
    const [status] = await sql<{ last_error: string }[]>`
      SELECT last_error FROM conditions.source_status WHERE source = ${source}`;
    expect(status?.last_error).toContain("node dist/feed-auth.js login eumetsat");

    await pgOAuthGrantStore(sql, secretsKey).locked("eumetsat", (_stored, write) =>
      write({
        refreshToken: "refresh-1",
        refreshIssuedAt: Date.parse(T),
        accessToken: "access-1",
        accessExpiresAt: Date.parse(T) + 8 * 3_600_000,
        rejectedAt: null,
        lastError: null,
        lastErrorAt: null,
        updatedAt: Date.parse(T),
      }),
    );
    const series = async () => {
      const [row] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM conditions.observation_latest WHERE source_id = ${source}`;
      return row!.n;
    };
    expect((await slstr.poll(later(T, 900))).error).toBeUndefined();
    expect(bearers).toEqual(new Set(["Bearer access-1"]));
    const downloads = () => slstr.requested.filter((url) => url.includes("/data/download/2.0.0/"));
    expect(downloads()).toHaveLength(3);
    expect(downloads()[0]).toBe(
      "https://api.eumetsat.int/data/download/2.0.0/collections/EO%3AEUM%3ADAT%3A0417/products/S3B_SL_2_FRP____20261016T191036_20261016T191336_20261016T200123_0179_125_370______MAR_O_NR_003.SEN3/entry?name=S3B_SL_2_FRP____20261016T191036_20261016T191336_20261016T200123_0179_125_370______MAR_O_NR_003.SEN3%2FFRP_MWIR1km_standard.csv",
    );
    expect(await series()).toBe(14);

    // The next poll lists the granules again and fetches none of the kept ones.
    expect((await slstr.poll(later(T, 1800))).error).toBeUndefined();
    expect(downloads()).toHaveLength(3);
    expect(await series()).toBe(14);

    const counted = async (minConfidence: string) => {
      const grid = await get(
        `/observations/grid?property=fire.frp&bbox=30,20,60,40&cellDeg=1&since=2026-10-16T00:00:00Z&minConfidence=${minConfidence}`,
      );
      const cells = grid["cells"] as [number, number, number, number, number][];
      return cells.reduce((sum, cell) => sum + cell[2], 0);
    };
    expect(await counted("low")).toBe(14);
    expect(await counted("nominal")).toBe(9);
    expect(await counted("high")).toBe(5);
  }, 60_000);

  it("usgs-quakes: the window read lists the month's quakes, and one gone from both roles is withdrawn", async () => {
    const month = JSON.parse(fixtureText("usgs-all-month.geojson")) as { features: Rec[] };
    let window = JSON.stringify(month);
    const usgs = harness("usgs-quakes", (url) =>
      url.endsWith("/all_day.geojson")
        ? new Response(fixture("usgs-all-day.geojson"))
        : new Response(window),
    );
    const T = "2026-10-09T01:20:00.000Z";
    const first = await usgs.poll(T);
    expect(first.error).toBeUndefined();
    // Every source record has a disposition, a quake in both roles counted once.
    expect(first.snapshot).toMatchObject({ accepted: 5 });

    const from = later(T, -30 * 86_400);
    const quakes = async () =>
      ids(
        await get(
          `/situations?domain=hazards&kind=natural_hazard&type=earthquake&from=${from}&limit=100`,
        ),
      )
        .map((id) => id.replace("oc:situation:usgs-quakes:", ""))
        .sort();
    expect(await quakes()).toEqual([
      "aka2026typggm",
      "us6000ty43",
      "us6000u0x4",
      "us6000u0xi",
      "uu80158811",
    ]);
    // Over in seconds: no current read lists them.
    expect(ids(await get("/situations?domain=hazards&type=earthquake"))).toEqual([]);

    window = JSON.stringify({
      ...month,
      features: month.features.filter((f) => f["id"] !== "us6000u0x4"),
    });
    const second = await usgs.poll(later(T, 900));
    expect(second.error).toBeUndefined();
    expect(second.deleted).toBe(1);
    expect(await quakes()).not.toContain("us6000u0x4");
  }, 60_000);

  it("us-nifc-fires: a fire in both layers is one record, and the poll's accounting holds", async () => {
    const nifc = harness("us-nifc-fires", (url) =>
      url.includes("WFIGS_Interagency_Perimeters_Current")
        ? new Response(fixture("nifc-perimeters.geojson"))
        : new Response(fixture("nifc-incidents.geojson")),
    );
    const result = await nifc.poll("2026-10-09T01:00:00.000Z");
    expect(result.error).toBeUndefined();
    const live = await nifc.live();
    // Three perimeters and three incident points: Aspen Acres is in both, the complex is skipped.
    expect(result.snapshot).toMatchObject({
      inputCount: 6,
      uniqueCount: 6,
      accepted: 4,
      terminal: 1,
    });
    expect(live).toHaveLength(4);
  }, 60_000);

  it("us-noaa-hms-smoke: a smoke polygon is current hours after its image sequence ended", async () => {
    const hms = harness("us-noaa-hms-smoke", () => new Response(fixture("hms-smoke.geojson")));
    // The sequences ended at 15:00 and 17:00.
    expect((await hms.poll("2026-09-30T19:50:00.000Z")).error).toBeUndefined();
    clock = "2026-09-30T20:00:00.000Z";
    const smoke = ids(await get("/situations?domain=hazards&kind=natural_hazard&type=smoke"));
    expect(smoke).toHaveLength(3);
    expect(smoke.every((id) => id.startsWith("oc:situation:us-noaa-hms-smoke:2026273-"))).toBe(
      true,
    );
  }, 60_000);
});

describe("hazards feeds in the catalogue", () => {
  it("holds the eighteen enabled feeds", () => {
    expect(HAZARDS.map((f) => f.id).sort()).toEqual([
      "ar-smn-alerts",
      "au-nsw-rfs-alerts",
      "ca-eccc-alerts",
      "de-dwd-alerts",
      "eu-effis-fires",
      "eu-meteoalarm-alerts",
      "eumetsat-slstr-fires",
      "gdacs-events",
      "jp-jma-alerts",
      "jp-jma-quakes",
      "nasa-eonet-events",
      "nasa-firms-modis-fires",
      "nasa-firms-viirs-fires",
      "nz-geonet-quakes",
      "us-nifc-fires",
      "us-noaa-hms-smoke",
      "us-nws-alerts",
      "usgs-quakes",
    ]);
  });

  it("credits the CC BY sources OC reshapes as modified", () => {
    const credit = (id: string) => HAZARDS.find((f) => f.id === id)?.attribution;
    expect(credit("gdacs-events")).toBe("GDACS, European Union (CC BY 4.0), modified");
    expect(credit("eu-effis-fires")).toMatch(/modified/);
  });
});

describe("JMA durable worker publication", () => {
  it("dispatches native reports, commits status and serves public API projections without CAP", async () => {
    const feed = { ...repoFeed("jp-jma-quakes"), disabled: undefined };
    await syncSources(sql, [feed]);
    const jmaApp = Fastify();
    registerScope(jmaApp, TOKEN);
    registerApiRoutes(jmaApp, sql, {
      registry,
      now: () => new Date(clock),
      catalog: {
        ...REPO_CATALOG,
        sources: [...REPO_CATALOG.sources, feed],
      },
    });
    await jmaApp.ready();
    const getJma = async (url: string) => {
      const response = await jmaApp.inject({ url });
      expect(response.statusCode).toBe(200);
      return response.json() as Rec;
    };
    clock = "2012-02-14T12:43:00Z";
    const message =
      "https://www.data.jma.go.jp/developer/xml/data/20120214124253_0_VXSE52_010000.xml";
    let index = `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated><entry><id>${message}</id><link href="${message}"/></entry></feed>`;
    let payload = fixture("jma/33_12_01_240613_VXSE52.xml");
    const requested: string[] = [];
    const deps = {
      sql,
      now: () => clock,
      lookup: fakeLookup,
      jmaNativeEntry: new URL("../../dist/jma-native-child.js", import.meta.url),
      model: { registry, instanceId: "test.local" },
      env: { OPENCONDITIONS_JMA_EGRESS_ID: "jma-api-test" },
      fetch: (async (input) => {
        requested.push(String(input));
        return new Response(String(input).includes("/data/") ? payload : index);
      }) as typeof fetch,
    };
    expect((await runSource(feed, deps)).count).toBe(1);
    const records = (await getJma("/situations?domain=hazards&type=earthquake"))[
      "records"
    ] as Rec[];
    const record = records.find((r) => (r["provenance"] as Rec)["sourceId"] === feed.id)!;
    expect(record).toBeDefined();
    expect(record["details"]).toMatchObject({
      jma: { messageUrl: message, infoKindVersion: "1.0_1" },
    });
    expect(record["details"]).not.toHaveProperty("cap");
    expect(record["details"]).not.toHaveProperty("magnitude");
    expect(
      (await jmaApp.inject({ url: `/situations/${encodeURIComponent(String(record["id"]))}` }))
        .statusCode,
    ).toBe(200);
    const geo = await getJma("/situations.geojson?domain=hazards&type=earthquake");
    expect((geo["features"] as Rec[]).length).toBeGreaterThan(0);
    expect((await getJma("/sources"))["sources"]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: feed.id })]),
    );
    const [status] =
      await sql`SELECT last_outcome, active_event_count FROM conditions.source_status WHERE source=${feed.id}`;
    expect(status).toMatchObject({ last_outcome: "partial", active_event_count: 1 });
    clock = "2012-02-14T12:43:01Z";
    expect((await runSource(feed, deps)).count).toBe(0);
    const [cachedStatus] =
      await sql`SELECT last_network_success_at FROM conditions.source_status WHERE source=${feed.id}`;
    expect(new Date(cachedStatus!.last_network_success_at).toISOString()).toBe(
      "2012-02-14T12:43:00.000Z",
    );
    const [cachedAttempt] =
      await sql`SELECT network_validated, payload_hashes FROM conditions.source_poll_attempt WHERE source=${feed.id} ORDER BY id DESC LIMIT 1`;
    expect(cachedAttempt!.network_validated).toBe(false);
    expect(cachedAttempt!.payload_hashes).toHaveLength(1);
    expect(requested.filter((u) => u === message)).toHaveLength(1);
    const [before] = await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
    clock = "2012-02-14T12:45:00Z";
    const uncleared = message.replace("20120214124253", "20120214124453");
    index = `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated><entry><id>${uncleared}</id><link href="${uncleared}"/></entry></feed>`;
    payload = Buffer.from(
      payload
        .toString()
        .replace(
          "<PublishingOffice>気象庁</PublishingOffice>",
          "<PublishingOffice>uncleared</PublishingOffice>",
        )
        .replace("2012-02-14T12:42:53Z", "2012-02-14T12:44:53Z"),
    );
    await expect(runSource(feed, deps)).rejects.toThrow("office");
    const [after] = await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
    expect(after!.value).toEqual(before!.value);
    expect((await getJma("/situations?domain=hazards&type=earthquake"))["records"]).toHaveLength(1);
    await expect(
      runSource({ ...repoFeed("jp-jma-alerts"), disabled: undefined }, deps),
    ).rejects.toThrow("bootstrap");
    await jmaApp.close();
  });
  it("serves complementary earthquake families and independent cancellations through the portable API", async () => {
    const feed = { ...repoFeed("jp-jma-quakes"), disabled: undefined };
    const quakeApp = Fastify();
    registerScope(quakeApp, TOKEN);
    registerApiRoutes(quakeApp, sql, {
      registry,
      now: () => new Date(clock),
      catalog: { ...REPO_CATALOG, sources: [...REPO_CATALOG.sources, feed] },
    });
    await quakeApp.ready();
    const event = "20091001134500";
    let payload = Buffer.alloc(0);
    let message = "";
    const deps = {
      sql,
      now: () => clock,
      lookup: fakeLookup,
      jmaNativeEntry: new URL("../../dist/jma-native-child.js", import.meta.url),
      model: { registry, instanceId: "test.local" },
      env: { OPENCONDITIONS_JMA_EGRESS_ID: "jma-api-test" },
      fetch: (async (input) =>
        new Response(
          String(input).includes("/data/")
            ? payload
            : `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated><entry><id>${message}</id><link href="${message}"/></entry></feed>`,
        )) as typeof fetch,
    };
    const native = async (
      name: string,
      family: string,
      step: number,
      transform = (xml: string) => xml,
    ) => {
      clock = new Date(Date.parse("2012-02-14T13:00:00Z") + step * 120000).toISOString();
      message = `https://www.data.jma.go.jp/developer/xml/data/20120214${String(130000 + step * 200)}_0_${family}_010000.xml`;
      payload = Buffer.from(
        transform(fixture(`jma/${name}.xml`).toString())
          .replace(/<DateTime>[^<]+<\/DateTime>/, `<DateTime>${clock}</DateTime>`)
          .replace(/<EventID>[^<]+<\/EventID>/, `<EventID>${event}</EventID>`)
          .replace("<Status>訓練</Status>", "<Status>通常</Status>"),
      );
      await runSource(feed, deps);
      const r = await quakeApp.inject({ url: "/situations?domain=hazards&type=earthquake" });
      expect(r.statusCode).toBe(200);
      return (r.json()["records"] as Rec[]).find(
        (r) => ((r["details"] as Rec)["jma"] as Rec)["eventId"] === event,
      );
    };
    await native("32-35_01_02_240613_VXSE52", "VXSE52", 0);
    const folded = await native("32-35_01_01_100806_VXSE51", "VXSE51", 1);
    expect(folded?.["details"]).toMatchObject({
      magnitude: { scale: "Mj" },
      jma: { intensity: "6-" },
    });
    const combined = await native("32-35_01_03_240613_VXSE53", "VXSE53", 2);
    expect(combined?.["details"]).toMatchObject({
      jma: {
        intensity: "5-",
        shakingAreas: expect.arrayContaining([expect.objectContaining({ code: "2230600" })]),
      },
    });
    const unknown52 = await native("33_12_01_240613_VXSE52", "VXSE52", 3, (xml) =>
      xml.replace("深さ　１０ｋｍ", "ごく浅い"),
    );
    expect(unknown52?.["details"]).not.toHaveProperty("magnitude");
    expect(unknown52?.["details"]).not.toHaveProperty("depth");
    expect(unknown52?.["details"]).toMatchObject({ jma: { intensity: "5-" } });
    const unknown53 = await native("32-35_01_03_240613_VXSE53", "VXSE53", 4, (xml) =>
      xml
        .replace(
          /<OriginTime>[^<]+<\/OriginTime>/,
          '<OriginTime xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true"/>',
        )
        .replace(/(<jmx_eb:Magnitude[^>]*>)[^<]+/, "$1NaN")
        .replace(/(<jmx_eb:Coordinate[^>]*>)[^<]+/, "$1"),
    );
    expect(unknown53?.["validity"]).not.toHaveProperty("start");
    expect(unknown53?.["details"]).not.toHaveProperty("magnitude");
    expect(unknown53?.["details"]).not.toHaveProperty("depth");
    expect(unknown53?.["location"]).toMatchObject({ geometry: null });
    const without53 = await native("32-35_06_06_100915_VXSE53", "VXSE53", 5);
    expect(without53?.["details"]).toMatchObject({
      jma: { intensity: "6-" },
    });
    expect(without53?.["validity"]).toMatchObject({ start: "2012-02-14T21:40:00+09:00" });
    expect(without53?.["details"]).not.toHaveProperty("magnitude");
    const without52 = await native("32-35_06_02_100915_VXSE52", "VXSE52", 6);
    expect(without52?.["details"]).not.toHaveProperty("magnitude");
    expect(without52?.["location"]).toMatchObject({ geometry: null });
    expect(((without52?.["details"] ?? {}) as Rec)["jma"]).toMatchObject({ family: "VXSE51" });
    const restored = await native("32-35_01_03_240613_VXSE53", "VXSE53", 7, (xml) =>
      xml.replace(/<OriginTime>[^<]+<\/OriginTime>/, "<OriginTime/>"),
    );
    expect(restored?.["validity"]).not.toHaveProperty("start");
    expect(JSON.stringify(restored?.["details"])).toContain("<OriginTime/>");
    const omitted = await native("32-35_01_02_240613_VXSE52", "VXSE52", 8, (xml) =>
      xml.replace(/<OriginTime>[^<]+<\/OriginTime>/, ""),
    );
    expect(omitted?.["validity"]).not.toHaveProperty("start");
    await quakeApp.close();
  });
  it("publishes each warning family under an explicit incomplete contract and retains empty-index state", async () => {
    const feed = { ...repoFeed("jp-jma-alerts"), disabled: undefined };
    await syncSources(sql, [feed]);
    const jmaApp = Fastify();
    registerScope(jmaApp, TOKEN);
    registerApiRoutes(jmaApp, sql, {
      registry,
      now: () => new Date(clock),
      catalog: { ...REPO_CATALOG, sources: [...REPO_CATALOG.sources, feed] },
    });
    await jmaApp.ready();
    const cases = [
      ["VPWW55", "VPWW55_JPTF_170922.xml"],
      ["VPWW56", "synthetic-jma-only-VPWW56.xml"],
      ["VPWW57", "VPWW57_JPTF_151056.xml"],
      ["VFVO50", "45_01_01_200522_VFVO50.xml"],
    ];
    const payloads = new Map<string, Buffer>();
    for (const [family, name] of cases) {
      payloads.set(
        `https://www.data.jma.go.jp/developer/xml/data/20261107010000_0_${family}_010000.xml`,
        Buffer.from(
          fixture(`jma/${name}`)
            .toString()
            .replace(/<DateTime>[^<]+<\/DateTime>/, "<DateTime>2026-11-07T01:00:00Z</DateTime>"),
        ),
      );
    }
    clock = "2026-11-07T01:01:00Z";
    let empty = false;
    const deps = {
      sql,
      now: () => clock,
      lookup: fakeLookup,
      jmaNativeEntry: new URL("../../dist/jma-native-child.js", import.meta.url),
      model: { registry, instanceId: "test.local" },
      env: {
        OPENCONDITIONS_JMA_EGRESS_ID: "warning-test",
        OPENCONDITIONS_JMA_WARNING_COVERAGE: "incomplete",
      },
      fetch: (async (input) => {
        const url = String(input);
        if (payloads.has(url)) return new Response(new Uint8Array(payloads.get(url)!));
        const family = url.includes("extra") ? "VPWW" : "VFVO";
        return new Response(
          `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated>${
            empty
              ? ""
              : [...payloads.keys()]
                  .filter((u) => u.includes(family))
                  .map((u) => `<entry><id>${u}</id><link href="${u}"/></entry>`)
                  .join("")
          }</feed>`,
        );
      }) as typeof fetch,
    };
    await runSource(feed, deps);
    const response = await jmaApp.inject({ url: "/situations?domain=hazards" });
    expect(response.statusCode).toBe(200);
    const records = (response.json() as Rec)["records"] as Rec[];
    const warnings = records.filter((r) => (r["provenance"] as Rec)["sourceId"] === feed.id);
    expect(new Set(warnings.map((r) => ((r["details"] as Rec)["jma"] as Rec)["family"]))).toEqual(
      new Set(cases.map((c) => c[0])),
    );
    for (const r of warnings) {
      expect((r["location"] as Rec)["geometry"]).toBeNull();
      expect(r["details"]).not.toHaveProperty("cap");
      expect(
        (await jmaApp.inject({ url: `/situations/${encodeURIComponent(String(r["id"]))}` }))
          .statusCode,
      ).toBe(200);
    }
    const [status] =
      await sql`SELECT last_outcome FROM conditions.source_status WHERE source=${feed.id}`;
    expect(status!.last_outcome).toBe("partial");
    const [initialized] = await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
    expect(initialized!.value.initialization).toMatchObject({
      source: feed.id,
      coverage: "incomplete",
      method: "rolling-index-observed-reports",
    });
    expect(initialized!.value.initialization.payloadHashes).toHaveLength(4);
    empty = true;
    clock = "2026-11-07T01:03:00Z";
    await runSource(feed, deps);
    const retained = (await jmaApp.inject({ url: "/situations?domain=hazards" })).json() as Rec;
    expect(
      (retained["records"] as Rec[]).filter(
        (r) => (r["provenance"] as Rec)["sourceId"] === feed.id,
      ),
    ).toHaveLength(warnings.length);
    // Preserve native warning content; shift only fixture Control clocks so each
    // official sequence can run through the same acquisition and restart path.
    const publicLandslides = (rows: Rec[]) =>
      rows.filter(
        (r) =>
          ((r["details"] as Rec)["jma"] as Rec | undefined)?.["family"] === "VPWW56" &&
          (r["provenance"] as Rec)["sourceId"] === feed.id,
      );
    const landslides = publicLandslides(warnings);
    expect(landslides.length).toBeGreaterThan(0);
    const timelines: [string, string, string[]][] = [
      ["VPWW55", "170922", ["10"]],
      ["VPWW55", "170925", ["03"]],
      ["VPWW55", "170928", ["03", "43"]],
      ["VPWW55", "170930", ["33"]],
      ["VPWW55", "170932", ["03", "43"]],
      ["VPWW55", "170934", ["03"]],
      ["VPWW55", "170936", ["10"]],
      ["VPWW55", "170938", []],
      ["VPWW56", "170922", ["29"]],
      ["VPWW56", "170925", ["09", "29"]],
      ["VPWW56", "170928", ["29", "49"]],
      ["VPWW56", "170930", ["29", "39"]],
      ["VPWW56", "170932", ["29", "49"]],
      ["VPWW56", "170936", ["29"]],
      ["VPWW56", "170938", []],
      ["VPWW57", "151056", ["19"]],
      ["VPWW57", "151653", ["08"]],
      ["VPWW57", "152115", ["48"]],
      ["VPWW57", "160734", ["38"]],
      ["VPWW57", "161105", ["48"]],
      ["VPWW57", "161106", []],
    ];
    empty = false;
    for (const [family, suffix, codes] of timelines) {
      clock = later(clock, 120);
      payloads.clear();
      const stamp = clock.replace(/[-:TZ.]/g, "").slice(0, 14);
      payloads.set(
        `https://www.data.jma.go.jp/developer/xml/data/${stamp}_0_${family}_010000.xml`,
        Buffer.from(
          fixture(`jma/${family}_JPTF_${suffix}.xml`)
            .toString()
            .replace(/<DateTime>[^<]+<\/DateTime>/, `<DateTime>${clock}</DateTime>`),
        ),
      );
      if (family === "VPWW56") {
        const [before] = await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
        await runSource(feed, deps);
        const [after] = await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
        expect(Object.entries(after!.value.areas).filter(([k]) => k.includes("VPWW56"))).toEqual(
          Object.entries(before!.value.areas).filter(([k]) => k.includes("VPWW56")),
        );
        const unit = JSON.stringify(["VPWW56", "", "横浜地方気象台"]);
        expect(after!.value.withheld[unit].controlAt, suffix).toBe(clock);
        const listing = await get("/situations?domain=hazards&limit=1000");
        expect(publicLandslides(listing["records"] as Rec[])).toEqual(landslides);
        // Actual partner fixtures, including release, are withheld. The separate
        // synthetic JMA-only landslide remains the last-good public record.
        continue;
      }
      await runSource(feed, deps);
      const result = (
        await jmaApp.inject({ url: "/situations?domain=hazards&limit=1000" })
      ).json() as Rec;
      const current = (result["records"] as Rec[]).filter(
        (r) => ((r["details"] as Rec)["jma"] as Rec | undefined)?.["family"] === family,
      );
      expect(
        [
          ...new Set(current.map((r) => ((r["details"] as Rec)["jma"] as Rec)["warningCode"])),
        ].sort(),
      ).toEqual(codes);
    }
    // Observed volcanic level-2 -> level-1 release; never infer a release from absence.
    clock = later(clock, 120);
    payloads.clear();
    payloads.set(
      "https://www.data.jma.go.jp/developer/xml/data/20261107020000_0_VFVO50_016000.xml",
      Buffer.from(
        fixture("jma/20261104010017_0_VFVO50_016000.xml")
          .toString()
          .replace(/<DateTime>[^<]+<\/DateTime>/, `<DateTime>${clock}</DateTime>`),
      ),
    );
    await runSource(feed, deps);
    const released = (
      await jmaApp.inject({ url: "/situations?domain=hazards&limit=1000" })
    ).json() as Rec;
    const volcanoes = (released["records"] as Rec[]).filter(
      (r) => ((r["details"] as Rec)["jma"] as Rec | undefined)?.["family"] === "VFVO50",
    );
    expect(volcanoes.every((r) => ((r["details"] as Rec)["jma"] as Rec)["eventId"] !== "105")).toBe(
      true,
    );
    expect(volcanoes.some((r) => ((r["details"] as Rec)["jma"] as Rec)["eventId"] === "306")).toBe(
      true,
    );
    const [releaseState] =
      await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
    const volcanoTombstones = Object.values(
      releaseState!.value.areas as Record<string, { ended: boolean; warning: { area: string } }>,
    ).filter((a) => a.warning.area === "105");
    expect(volcanoTombstones.length).toBeGreaterThan(0);
    expect(volcanoTombstones.every((a) => a.ended)).toBe(true);
    await jmaApp.close();
  });
  it.each([false, true])(
    "retains last-good warnings through mixed rights recovery and hidden terminals (reverse=%s)",
    async (reverse) => {
      const feed = {
        ...repoFeed("jp-jma-alerts"),
        id: `jp-jma-mixed-${reverse}`,
        disabled: undefined,
      };
      await syncSources(sql, [feed]);
      await sql`DELETE FROM conditions.jma_download`;
      await sql`INSERT INTO conditions.federation_subscription (id, peer_id, delivery_mode, created_at, updated_at) VALUES (${feed.id}, ${feed.id}, 'pull', now(), now())`;
      const api = Fastify();
      registerScope(api, TOKEN);
      registerApiRoutes(api, sql, {
        registry,
        now: () => new Date(clock),
        catalog: { ...REPO_CATALOG, sources: [...REPO_CATALOG.sources, feed] },
      });
      await api.ready();
      clock = "2026-11-09T11:17:00Z";
      const base = fixtureText("jma/synthetic-jma-only-VPWW56.xml");
      const body = (at: string, extra = "", cancelled = false) =>
        base
          .replace(/<DateTime>[^<]+<\/DateTime>/, `<DateTime>${at}</DateTime>`)
          .replace("</Body>", `${extra}</Body>`)
          .replace(
            "<InfoType>発表</InfoType>",
            cancelled ? "<InfoType>取消</InfoType>" : "<InfoType>発表</InfoType>",
          );
      const url = (stamp: string, family = "VPWW56") =>
        `https://www.data.jma.go.jp/developer/xml/data/${stamp}_0_${family}_010000.xml`;
      let selected = new Map([[url("20261109110000"), body("2026-11-09T11:00:00Z")]]);
      const deps = {
        sql,
        now: () => clock,
        lookup: fakeLookup,
        jmaNativeEntry: new URL("../../dist/jma-native-child.js", import.meta.url),
        model: { registry, instanceId: "test.local" },
        env: {
          OPENCONDITIONS_JMA_EGRESS_ID: "mixed",
          OPENCONDITIONS_JMA_WARNING_COVERAGE: "incomplete",
        },
        fetch: (async (input) => {
          const u = String(input);
          if (selected.has(u)) return new Response(selected.get(u));
          const links = [...selected.keys()].filter((k) =>
            u.includes("extra") ? k.includes("VPWW") : k.includes("VFVO"),
          );
          return new Response(
            `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated>${links.map((k) => `<entry><id>${k}</id><link href="${k}"/></entry>`).join("")}</feed>`,
            { headers: { etag: clock } },
          );
        }) as typeof fetch,
      };
      const records = async () =>
        (
          ((await api.inject({ url: "/situations?domain=hazards&limit=1000" })).json() as Rec)[
            "records"
          ] as Rec[]
        ).filter((r) => (r["provenance"] as Rec)["sourceId"] === feed.id);
      await runSource(feed, deps);
      const initial = await records();
      expect(initial.length).toBeGreaterThan(0);
      const initial56 = initial.filter(
        (r) => ((r["details"] as Rec)["jma"] as Rec)["family"] === "VPWW56",
      );
      clock = "2026-11-09T11:40:00Z";
      const entries: [string, string][] = [
        [
          url("20261109113000"),
          body("2026-11-09T11:30:00Z", "<Text>Copyright Partner</Text>", true),
        ],
        [
          url("20261107070852", "VPWW55"),
          fixtureText("jma/live-20261109/20261107070852_0_VPWW55_150000.xml"),
        ],
        [
          url("20261104010017", "VFVO50"),
          fixtureText("jma/live-20261109/20261104010017_0_VFVO50_016000.xml"),
        ],
      ];
      selected = new Map(reverse ? entries.reverse() : entries);
      await runSource(feed, deps);
      const mixed = await records();
      expect(mixed.some((r) => ((r["details"] as Rec)["jma"] as Rec)["family"] === "VPWW55")).toBe(
        true,
      );
      expect(
        mixed.filter((r) => ((r["details"] as Rec)["jma"] as Rec)["family"] === "VPWW56"),
      ).toEqual(initial56);
      const [held] = await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
      expect(Object.values(held!.value.withheld)).toEqual([
        expect.objectContaining({ controlAt: "2026-11-09T11:30:00Z" }),
      ]);
      expect(JSON.stringify(held!.value)).not.toContain("Copyright Partner");
      // A new invocation after a gap reads packed JSONB, not in-memory admission state.
      clock = "2026-11-09T12:00:00Z";
      selected = new Map([[url("20261109112000"), body("2026-11-09T11:20:00Z")]]);
      await runSource(feed, deps);
      expect(await records()).toEqual(mixed);
      for (const path of [
        "/situations?domain=hazards&limit=1000",
        "/situations.geojson?domain=hazards&limit=1000",
        `/situations/${encodeURIComponent(String(initial56[0]!["id"]))}`,
      ]) {
        const response = await api.inject({ url: path });
        expect(response.statusCode).toBe(200);
        expect(response.body).not.toContain("Copyright Partner");
        expect(response.body).toContain(feed.attribution);
      }
      expect(JSON.stringify((await readWholeOutbox(sql, clock)).orderedItems)).not.toContain(
        "Copyright Partner",
      );
      const [status] =
        await sql`SELECT last_outcome FROM conditions.source_status WHERE source=${feed.id}`;
      expect(status!.last_outcome).toBe("partial");
      const { reconcileJmaIn } = await import("../pipeline/jma-state-store.js");
      const { readJmaReport } = await import("@openconditions/hazards");
      const [beforeRollback] =
        await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
      const cacheBefore = await sql`SELECT * FROM conditions.jma_download ORDER BY url`;
      const terminal = readJmaReport(
        Buffer.from(body("2026-11-09T12:01:00Z", "<Text>Copyright Partner</Text>", true)),
        "VPWW56",
      );
      await expect(
        reconcileJmaIn(
          sql,
          feed.id,
          [terminal],
          Date.parse("2026-11-09T12:02:00Z"),
          true,
          async () => {
            throw new Error("forced publication rollback");
          },
          undefined,
          true,
        ),
      ).rejects.toThrow("forced publication rollback");
      const controller = new AbortController();
      const publicBefore = await records();
      const outboxBefore = JSON.stringify((await readWholeOutbox(sql, clock)).orderedItems);
      const statusBefore =
        await sql`SELECT * FROM conditions.source_status WHERE source=${feed.id}`;
      await expect(
        reconcileJmaIn(
          sql,
          feed.id,
          [terminal],
          Date.parse("2026-11-09T12:02:00Z"),
          true,
          async (tx) => {
            await tx`UPDATE conditions.source_status SET last_outcome='failed' WHERE source=${feed.id}`;
            controller.abort(new Error("controlled transaction cancellation"));
          },
          undefined,
          true,
          controller.signal,
        ),
      ).rejects.toThrow("controlled transaction cancellation");
      expect(await records()).toEqual(publicBefore);
      expect(JSON.stringify((await readWholeOutbox(sql, clock)).orderedItems)).toEqual(
        outboxBefore,
      );
      expect(await sql`SELECT * FROM conditions.source_status WHERE source=${feed.id}`).toEqual(
        statusBefore,
      );
      const [afterRollback] =
        await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
      expect(afterRollback!.value).toEqual(beforeRollback!.value);
      expect(await sql`SELECT * FROM conditions.jma_download ORDER BY url`).toEqual(cacheBefore);
      expect(await records()).toEqual(mixed);
      await api.close();
      await sql`DELETE FROM conditions.jma_download`;
    },
  );
  it("withholds uncleared native material before state, public projections, federation and raw archive", async () => {
    const feed = { ...repoFeed("jp-jma-quakes"), id: "jp-jma-rights", disabled: undefined };
    await syncSources(sql, [feed]);
    await sql`INSERT INTO conditions.federation_subscription
      (id, peer_id, delivery_mode, created_at, updated_at)
      VALUES ('jma-rights', 'jma-rights', 'pull', now(), now())`;
    const api = Fastify();
    registerScope(api, TOKEN);
    registerApiRoutes(api, sql, {
      registry,
      now: () => new Date(clock),
      catalog: { ...REPO_CATALOG, sources: [...REPO_CATALOG.sources, feed] },
    });
    await api.ready();
    clock = "2026-11-07T03:00:00Z";
    const clean = fixtureText("jma/33_12_01_240613_VXSE52.xml").replace(
      "2012-02-14T12:42:53Z",
      clock,
    );
    const original =
      "https://www.data.jma.go.jp/developer/xml/data/20261107030000_0_VXSE52_010000.xml";
    let message = original;
    let payload = clean;
    const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes("/data/")) return new Response(url === original ? clean : payload);
      // A failed poll triggers gap recovery. Keep the hourly index on the cleared
      // report so its cached entry cannot mask the next short-index mutation.
      const id = url.endsWith("_l.xml") ? original : message;
      return new Response(
        `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated><entry><id>${id}</id><link href="${id}"/></entry></feed>`,
      );
    });
    const deps = {
      sql,
      now: () => clock,
      lookup: fakeLookup,
      jmaNativeEntry: new URL("../../dist/jma-native-child.js", import.meta.url),
      model: { registry, instanceId: "test.local" },
      env: { OPENCONDITIONS_JMA_EGRESS_ID: "rights-test" },
      fetch: fetcher as typeof fetch,
    };
    await runSource(feed, deps);
    const listing = (
      await api.inject({ url: "/situations?domain=hazards&limit=1000" })
    ).json() as Rec;
    const record = (listing["records"] as Rec[]).find(
      (r) => (r["provenance"] as Rec)["sourceId"] === feed.id,
    )!;
    expect(record).toBeDefined();
    expect(JSON.stringify(record)).toContain(feed.attribution);
    const urls = [
      "/situations?domain=hazards&limit=1000",
      "/situations.geojson?domain=hazards&limit=1000",
      `/situations/${encodeURIComponent(String(record["id"]))}`,
    ];
    const before = await Promise.all(urls.map(async (url) => (await api.inject({ url })).json()));
    const [state] = await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
    const exported = await readWholeOutbox(sql, clock);
    expect(JSON.stringify(exported.orderedItems)).toContain(feed.id);
    const credit = "unreviewed embedded credit or restriction";
    const xmlForm = "unsupported or invalid XML form";
    const office = "unreviewed publishing/editorial/embedded office";
    const prefix = "unsupported namespace prefix or binding";
    const extras: [string, string][] = [
      ["<Text>&#x8ee2;&#x8f09;&#x7981;&#x6b62;</Text>", credit],
      ["<Text>&#169; Partner</Text>", credit],
      ...[0, 1, 11, 0xfffe, 0xffff].map((point): [string, string] => [
        `<Text>${String.fromCodePoint(point)}</Text>`,
        "forbidden literal XML character",
      ]),
      ['<Text description="&#67;opyright Partner">native</Text>', credit],
      ["<!-- Copyright Partner; all rights reserved -->", xmlForm],
      ["<![CDATA[Copyright Partner]]>", xmlForm],
      ["<?credit Copyright Partner?>", xmlForm],
    ];
    const mutations: [string, string][] = [
      [
        clean.replace("<OriginTime>", '<OriginTime xmlnsghost:nil="true">'),
        "unsupported namespaced attribute",
      ],
      [clean.replace('encoding="UTF-8"', 'encoding="UTF-8" credit="Copyright Partner"'), xmlForm],
      ...extras.flatMap(([extra, refusal]) =>
        ["発表", "取消"].map((kind): [string, string] => [
          clean
            .replace("<InfoType>発表</InfoType>", `<InfoType>${kind}</InfoType>`)
            .replace("</Body>", `${extra}</Body>`),
          refusal,
        ]),
      ),
      [
        clean.replace(
          'xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/elementBasis1/"',
          'xmlns:jmx_eb="http://xml.kishou.go.jp/jmaxml1/body/meteorology1/"',
        ),
        prefix,
      ],
      [
        clean.replace(
          "<OriginTime>",
          '<OriginTime xmlns:nilx="http://www.w3.org/2001/XMLSchema-instance" nilx:nil="true">',
        ),
        prefix,
      ],
      [
        clean.replace(
          "<PublishingOffice>気象庁</PublishingOffice>",
          "<PublishingOffice>uncleared</PublishingOffice>",
        ),
        office,
      ],
      [
        clean.replace(
          "<EditorialOffice>気象庁本庁</EditorialOffice>",
          "<EditorialOffice>uncleared</EditorialOffice>",
        ),
        office,
      ],
      [
        clean.replace(
          "</Body>",
          '<OfficeInfo><Office type="補足情報担当"><Name>uncleared</Name></Office></OfficeInfo></Body>',
        ),
        office,
      ],
      [
        clean.replace("</Body>", "<Credit>uncleared</Credit></Body>"),
        "unreviewed native element/credit",
      ],
      [clean.replace("</Body>", "<Text>転載禁止</Text></Body>"), credit],
      [
        clean.replace("</Body>", '<Text rights="reserved">unchanged</Text></Body>'),
        "unreviewed native rights attribute",
      ],
      // Restricted cancellation must not erase a previously cleared event.
      [
        clean
          .replace("<InfoType>発表</InfoType>", "<InfoType>取消</InfoType>")
          .replace("</Body>", "<Text>再配布禁止</Text></Body>"),
        credit,
      ],
    ];
    for (const [native, refusal] of mutations) {
      expect(native).not.toBe(clean);
      clock = later(clock, 120);
      const stamp = clock.replace(/[-:TZ.]/g, "").slice(0, 14);
      message = `https://www.data.jma.go.jp/developer/xml/data/${stamp}_0_VXSE52_010000.xml`;
      payload = native.replace("2026-11-07T03:00:00Z", clock);
      fetcher.mockClear();
      await expect(runSource(feed, deps)).rejects.toThrow(`JMA: ${refusal}`);
      expect(fetcher.mock.calls.map(([url]) => String(url))).toContain(message);
      const [after] = await sql`SELECT value FROM conditions.jma_state WHERE source=${feed.id}`;
      expect(after!.value).toEqual(state!.value);
      for (const [n, url] of urls.entries()) {
        const response = await api.inject({ url });
        expect(response.statusCode).toBe(200);
        const body = response.json() as Rec;
        const previous = before[n] as Rec;
        // Collection metadata reflects the failed poll; canonical records remain unchanged.
        expect(body["records"] ?? body["features"] ?? body).toEqual(
          previous["records"] ?? previous["features"] ?? previous,
        );
      }
      expect(await readWholeOutbox(sql, clock)).toEqual(exported);
      const [attempt] =
        await sql`SELECT outcome FROM conditions.source_poll_attempt WHERE source=${feed.id} ORDER BY id DESC LIMIT 1`;
      expect(attempt!.outcome).toBe("failed");
    }
    const raw = {
      capture: vi.fn(async () => {}),
      writer: vi.fn(async () => undefined),
      finish: vi.fn(async () => {}),
    };
    fetcher.mockClear();
    await expect(runSource(feed, { ...deps, raw })).rejects.toThrow("raw archive");
    expect(fetcher).not.toHaveBeenCalled();
    expect(raw.capture).not.toHaveBeenCalled();
    expect(raw.writer).not.toHaveBeenCalled();
    expect(raw.finish).not.toHaveBeenCalled();
    const rows = await sql`SELECT 1 FROM conditions.raw_payload WHERE source_id=${feed.id}`;
    expect(rows).toHaveLength(0);
    await api.close();
  });
});

describe("JMA retained operational byte qualification", () => {
  it("publishes exact bounded official quake/rain bytes and retains incomplete state on restart", async () => {
    const now = "2026-11-09T11:20:00Z";
    clock = now;
    const quakes = repoFeed("jp-jma-quakes");
    const alerts = repoFeed("jp-jma-alerts");
    expect(quakes.disabled).toBeUndefined();
    expect(alerts.disabled).toBeUndefined();
    await syncSources(sql, [quakes, alerts]);
    const files = [
      "20261109045431_0_VXSE51_010000.xml",
      "20261109045644_0_VXSE52_010000.xml",
      "20261109050528_0_VXSE53_010000.xml",
      "20261107070852_0_VPWW55_150000.xml",
    ];
    const payloads = new Map(
      files.map((name) => [
        `https://www.data.jma.go.jp/developer/xml/data/${name}`,
        fixture(`jma/live-20261109/${name}`),
      ]),
    );
    const calls: string[] = [];
    const deps = {
      sql,
      now: () => clock,
      lookup: fakeLookup,
      jmaNativeEntry: new URL("../../dist/jma-native-child.js", import.meta.url),
      model: { registry, instanceId: "test.local" },
      env: {
        OPENCONDITIONS_JMA_EGRESS_ID: "retained-operational",
        OPENCONDITIONS_JMA_WARNING_COVERAGE: "incomplete",
      },
      fetch: (async (input) => {
        const url = String(input);
        calls.push(url);
        const body = payloads.get(url);
        if (body) return new Response(new Uint8Array(body));
        // Deliberately bounded selection, not an unmodified provider index or census.
        const selected = [...payloads.keys()].filter((u) =>
          u.includes(url.includes("extra") ? "VPWW" : "VXSE"),
        );
        return new Response(
          `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated>${selected.map((u) => `<entry><id>${u}</id><link href="${u}"/></entry>`).join("")}</feed>`,
        );
      }) as typeof fetch,
    };
    const app = Fastify();
    registerScope(app, TOKEN);
    registerApiRoutes(app, sql, { registry, now: () => new Date(clock), catalog: REPO_CATALOG });
    await app.ready();
    try {
      await runSource(quakes, deps);
      await runSource(alerts, deps);
      const response = await app.inject({ url: "/situations?domain=hazards&limit=1000" });
      expect(response.statusCode).toBe(200);
      const records = (response.json() as Rec)["records"] as Rec[];
      const native = records.filter((r) =>
        [quakes.id, alerts.id].includes((r["provenance"] as Rec)["sourceId"] as string),
      );
      const quake = native.find((r) => JSON.stringify(r).includes("20261109045644_0_VXSE52"));
      expect(quake?.["details"]).toMatchObject({
        magnitude: { value: 5.9, scale: "Mj" },
        depth: { value: 10000, unit: "m" },
      });
      expect((quake?.["location"] as Rec)?.["geometry"]).toMatchObject({
        type: "Point",
        coordinates: [142.2, 36.2],
      });
      const rain = native.filter(
        (r) => ((r["details"] as Rec)["jma"] as Rec)?.["family"] === "VPWW55",
      );
      expect(rain.length).toBeGreaterThan(0);
      for (const record of rain) {
        expect((record["location"] as Rec)["geometry"]).toBeNull();
        expect(record["details"]).not.toHaveProperty("cap");
        expect(JSON.stringify(record)).toContain("Japan Meteorological Agency");
        expect(
          (await app.inject({ url: `/situations/${encodeURIComponent(String(record["id"]))}` }))
            .statusCode,
        ).toBe(200);
      }
      const [state] = await sql`SELECT value FROM conditions.jma_state WHERE source=${alerts.id}`;
      expect(state!.value.initialization.coverage).toBe("incomplete");
      // Fresh invocation reuses persisted payloads and retains the original fetch clock.
      clock = "2026-11-09T11:20:01Z";
      await runSource(alerts, { ...deps });
      for (const u of payloads.keys()) expect(calls.filter((c) => c === u)).toHaveLength(1);
      expect((await app.inject({ url: "/sources" })).statusCode).toBe(200);
      expect((await app.inject({ url: "/situations.geojson?domain=hazards" })).statusCode).toBe(
        200,
      );
    } finally {
      await app.close();
    }
  });
});

describe("NSW RFS current incidents qualification", () => {
  // Both captures share the database's hash index until the suite finishes.
  let rawDir: string;
  beforeAll(() => {
    rawDir = mkdtempSync(join(tmpdir(), "nsw-rfs-qualification-"));
  });
  afterAll(() => {
    if (!rawDir) return;
    if (process.env["KEEP_NSW_RFS_RAW_STAGE"] === "1") console.info("NSW_RFS_RAW_STAGE", rawDir);
    else rmSync(rawDir, { recursive: true, force: true });
  });
  it.each([
    ["nsw-rfs-current", "nsw-rfs-expected", "2026-11-07T17:13:00Z"],
    ["nsw-rfs-activation", "nsw-rfs-activation-expected", "2026-11-09T09:10:49Z"],
  ])(
    "qualifies %s through acquisition, parser child, PostGIS and API",
    async (capture, expectation, T) => {
      const expected = JSON.parse(fixtureText(`${expectation}.json`)) as {
        identifier: string;
        incident: string;
        sent: string;
        effective: string;
        expires: string;
        instruction: string;
        coordinates: number[];
      }[];
      expect(expected.length).toBeGreaterThan(0);
      const credit =
        "© State of New South Wales (NSW Rural Fire Service). For current information go to www.rfs.nsw.gov.au. Current Incidents, https://www.rfs.nsw.gov.au/fire-information/fires-near-me; CC BY 3.0 AU, https://creativecommons.org/licenses/by/3.0/au/. Modified by OpenConditions: CAP conversion, fire filtering and incident anchors; polygons omitted. No endorsement implied.";
      const attribution = {
        provider: credit,
        license: "CC-BY-3.0-AU",
        licenseUrl: "https://creativecommons.org/licenses/by/3.0/au/",
      };
      let body = fixtureText(`${capture}.xml`);
      let unchanged = false;
      const requests: RequestInit[] = [];
      const rfs = harness(
        "au-nsw-rfs-alerts",
        (_url, init) => {
          requests.push({ headers: Object.fromEntries(new Headers(init?.headers).entries()) });
          return unchanged
            ? new Response(null, { status: 304 })
            : new Response(body, { headers: { etag: '"rfs-fixture"' } });
        },
        undefined,
        createRawArchive(sql, { dir: rawDir }),
      );
      Object.assign(rfs.feed, { rfsCurrentSnapshotQualified: false });
      // Unqualified configuration must retain last-good data even for valid input.
      const refused = await rfs.poll(T);
      expect(refused.outcome).toBe("failed");
      expect(refused.error).toMatch(/not qualified/);
      expect(await rfs.live()).toEqual([]);
      Object.assign(rfs.feed, { rfsCurrentSnapshotQualified: true });
      // Replay captured provider bytes; this is local qualification, not new HTTP.
      delete rfs.roles.lastFetchedAt["alerts"];
      const child = createParseProcess({ minBytes: 0 });
      const dispatched = vi.spyOn(child, "parse");
      try {
        const first = await rfs.poll(later(T, 1), child);
        expect(first.error).toBeUndefined();
        expect(dispatched).toHaveBeenCalledOnce();
        expect(dispatched.mock.calls[0]![0].feed.id).toBe(rfs.feed.id);
      } finally {
        dispatched.mockRestore();
        await child.close();
      }
      const live = await rfs.live();
      const rawRows =
        await sql`SELECT hash, bytes_raw, storage_key FROM conditions.raw_payload WHERE source_id = 'au-nsw-rfs-alerts' AND hash = ${createHash("sha256").update(body).digest("hex")}`;
      expect(rawRows).toHaveLength(1);
      expect(Number(rawRows[0]!.bytes_raw)).toBe(Buffer.byteLength(body));
      expect(readFileSync(join(rawDir, rawRows[0]!.storage_key)).length).toBeGreaterThan(0);

      expect(live).toHaveLength(expected.length);
      const result = await get(
        "/situations?domain=hazards&kind=alert&bbox=140,-38,154,-28&limit=100",
      );
      const records = (result["records"] as Rec[]).filter((r) =>
        String(r["id"]).includes("au-nsw-rfs-alerts"),
      );
      const expectedIds = expected
        .map((e) => `oc:situation:au-nsw-rfs-alerts:${e.incident}`)
        .sort();
      expect(records.map((r) => r["id"]).sort()).toEqual(expectedIds);
      const assertRecord = (record: Rec, e: (typeof expected)[number]) => {
        expect(record).toMatchObject({
          id: `oc:situation:au-nsw-rfs-alerts:${e.incident}`,
          groupId: `nsw-rfs:webmaster@rfs.nsw.gov.au:${e.incident}`,
          instruction: [{ lang: "en-AU", text: e.instruction }],
          effects: [],
          location: {
            extent: "point",
            fuzziness: "extent_unknown",
            geometry: { type: "Point", coordinates: e.coordinates },
          },
          provenance: {
            sourceId: "au-nsw-rfs-alerts",
            recordId: e.identifier,
            sourceUpdatedAt: e.sent,
            attribution,
          },
          details: {
            cap: {
              identifier: e.identifier,
              sent: e.sent,
              effective: e.effective,
              expires: e.expires,
            },
          },
        });
      };
      for (const e of expected)
        assertRecord(
          records.find((r) => r["id"] === `oc:situation:au-nsw-rfs-alerts:${e.incident}`)!,
          e,
        );
      const geo = await get("/situations.geojson?domain=hazards&bbox=140,-38,154,-28&limit=100");
      const features = (geo["features"] as Rec[]).filter((f) =>
        String((f["properties"] as Rec)["id"]).includes("au-nsw-rfs-alerts"),
      );
      expect(features.map((f) => (f["properties"] as Rec)["id"]).sort()).toEqual(expectedIds);
      for (const e of expected) {
        const feature = features.find(
          (f) => (f["properties"] as Rec)["id"] === `oc:situation:au-nsw-rfs-alerts:${e.incident}`,
        )!;
        expect(feature["geometry"]).toEqual({ type: "Point", coordinates: e.coordinates });
        // GeoJSON moves geometry to the feature, retaining point precision on location.
        const properties = feature["properties"] as Rec;
        assertRecord(
          {
            ...properties,
            location: { ...(properties["location"] as Rec), geometry: feature["geometry"] },
          },
          e,
        );
      }
      const sources = await get("/sources");
      const source = (sources["sources"] as Rec[]).find((r) => r["id"] === "au-nsw-rfs-alerts");
      expect(source).toMatchObject({
        id: "au-nsw-rfs-alerts",
        license: attribution.license,
        attribution: credit,
        homepage: "https://www.rfs.nsw.gov.au/fire-information/fires-near-me",
        terms: { url: "https://www.rfs.nsw.gov.au/fire-information/fires-near-me" },
        licensing: { declarations: [{ text: attribution.license, url: attribution.licenseUrl }] },
      });
      const original = body;
      for (const adverse of [
        revisionCycle(original, 2),
        revisionCycle(original, 4),
        original.replace("<headline>", "<headline>No redistribution. "),
        ...malformedInfo.map((extra) => original.replace("<info>", `<info>${extra}`)),
      ]) {
        body = adverse;
        delete rfs.roles.lastFetchedAt["alerts"];
        expect((await rfs.poll(later(T, 10))).error).toBeDefined();
        expect(await rfs.live()).toEqual(live);
        const retained = await get("/situations?domain=hazards&bbox=140,-38,154,-28&limit=100");
        expect(
          (retained["records"] as Rec[]).filter((r) =>
            String(r["id"]).includes("au-nsw-rfs-alerts"),
          ),
        ).toEqual(records);
        const retainedGeo = await get(
          "/situations.geojson?domain=hazards&bbox=140,-38,154,-28&limit=100",
        );
        expect(JSON.stringify(retainedGeo)).not.toMatch(
          /No redistribution|Evacuate immediately|cycle-/,
        );
      }
      body = original;
      // Valid bytes with a subset are still forbidden when the independent gate is false.
      Object.assign(rfs.feed, { rfsCurrentSnapshotQualified: false });
      body = body.replace(/<contentObject>[\s\S]*?<\/contentObject>/, "");
      expect((await rfs.poll(later(T, 1801))).outcome).toBe("failed");
      expect(await rfs.live()).toEqual(live);
      Object.assign(rfs.feed, { rfsCurrentSnapshotQualified: true });
      body = "<html>upstream error</html>";
      delete rfs.roles.lastFetchedAt["alerts"];
      expect((await rfs.poll(later(T, 1802))).error).toBeDefined();
      expect(await rfs.live()).toEqual(live);
      body = fixtureText(`${capture}.xml`);
      delete rfs.roles.lastFetchedAt["alerts"];
      expect((await rfs.poll(later(T, 1803))).error).toBeUndefined();
      // Constructed reissuance updates the same incident row; partial/empty cannot withdraw.
      const oldMessage = expected[0]!.identifier;
      body = body.replaceAll(oldMessage, `constructed-reissue:${oldMessage}`);
      delete rfs.roles.lastFetchedAt["alerts"];
      const replacement = await rfs.poll(later(T, 1804));
      expect(replacement.error).toBeUndefined();
      expect(replacement).toMatchObject({ count: 1, updated: 1, deleted: 0 });
      expect(await rfs.live()).toEqual(live);
      body = body.replace(/<contentObject>[\s\S]*?<\/contentObject>/, "");
      delete rfs.roles.lastFetchedAt["alerts"];
      expect((await rfs.poll(later(T, 1805))).error).toBeUndefined();
      expect(await rfs.live()).toEqual(live);
      body = body.replace(/<contentObject>[\s\S]*?<\/contentObject>/g, "");
      delete rfs.roles.lastFetchedAt["alerts"];
      expect((await rfs.poll(later(T, 1806))).error).toBeDefined();
      expect(await rfs.live()).toEqual(live);
      body = fixtureText(`${capture}.xml`);
      delete rfs.roles.lastFetchedAt["alerts"];
      expect((await rfs.poll(later(T, 1807))).error).toBeUndefined();
      // A 304 cannot renew source time or prolong message freshness.
      unchanged = true;
      const stale = await rfs.poll(later(T, 3607));
      expect(stale.error).toBeDefined();
      expect(stale.error).toMatch(/fresh/);
      expect(JSON.stringify(requests)).toContain("rfs-fixture");
      await sweepRecords(sql, {
        now: clock,
        registry,
        instanceId: "test.local",
        maxAgeSec: 3600,
        historyDays: 90,
      });
      const after = await get("/situations?domain=hazards&bbox=140,-38,154,-28&limit=100");
      expect(
        (after["records"] as Rec[]).filter((r) => String(r["id"]).includes("au-nsw-rfs-alerts")),
      ).toEqual([]);
    },
  );
});

it("retains newer instructions against fresh-window source clock rollback through actual worker and API", async () => {
  const T = "2026-11-09T09:10:49Z";
  const original = fixtureText("nsw-rfs-activation.xml");
  const expected = JSON.parse(fixtureText("nsw-rfs-activation-expected.json"))[0];
  const first = original.match(/<contentObject>[\s\S]*?<\/contentObject>/)![0];
  const newer = first
    .replace(/<identifier>[^<]+/, "<identifier>review-newer-message")
    .replace(/<sent>[^<]+/, "<sent>2026-11-09T20:10:00+11:00")
    .replace(/<effective>[^<]+/, "<effective>2026-11-09T20:10:00+11:00")
    .replace(
      /<instruction>[\s\S]*?<\/instruction>/,
      "<instruction>REVIEW NEWER SAFETY INSTRUCTION</instruction>",
    );
  let body = original
    .replace(first, newer)
    .replace(/<dateTimeSent>[^<]+/, "<dateTimeSent>2026-11-09T20:10:15+11:00");
  const validators: (string | null)[] = [];
  let etag = '"ordering-newer"';
  const h = harness("au-nsw-rfs-alerts", (_url, init) => {
    validators.push(new Headers(init?.headers).get("if-none-match"));
    return new Response(body, { headers: { etag } });
  });
  Object.assign(h.feed, { rfsCurrentSnapshotQualified: true });
  const a = await h.poll(later(T, 60));
  expect(a.error).toBeUndefined();
  const read = async () => {
    const r = await app.inject({
      method: "GET",
      url: "/situations?domain=hazards&bbox=140,-38,154,-28&limit=100",
    });
    expect(r.statusCode).toBe(200);
    return r
      .json()
      .records.find((x: Rec) => x.id === `oc:situation:au-nsw-rfs-alerts:${expected.incident}`);
  };
  const before = await read();
  expect(JSON.stringify(before.instruction)).toContain("REVIEW NEWER");
  body = original;
  etag = '"ordering-refused"';
  delete h.roles.lastFetchedAt["alerts"];
  const b = await h.poll(later(T, 61));
  expect(b.error).toMatch(/RFS.*ordering/);
  const after = await read();

  expect(after).toEqual(before);
  const durable = async () =>
    sql`SELECT * FROM conditions.nsw_rfs_clock WHERE source_id = ${h.feed.id} ORDER BY incident_id`;
  const rows = async () =>
    sql`SELECT record, revision, expires_at, tombstoned_at FROM conditions.situation WHERE source_id = ${h.feed.id} ORDER BY id`;
  const receipt = await durable();
  const records = await rows();
  const advanced = (xml: string, time = "2026-11-09T20:10:30+11:00") =>
    xml.replace(/<dateTimeSent>[^<]+/, `<dateTimeSent>${time}`);
  // A newer envelope and geometry metadata cannot promote an older CAP revision.
  for (const candidate of [
    advanced(original),
    advanced(original).replace(/<circle>[^<]+/, "<circle>-31.8,148.1 0"),
    advanced(
      original.replace(
        first,
        newer.replace("REVIEW NEWER SAFETY INSTRUCTION", "CONFLICTING SAME TIME"),
      ),
    ),
  ]) {
    body = candidate;
    delete h.roles.lastFetchedAt["alerts"];
    expect((await h.poll(later(T, 62))).error).toMatch(/RFS ordering/);
    expect(await rows()).toEqual(records);
    expect(await durable()).toEqual(receipt);
    expect(await read()).toEqual(before);
    expect(validators.at(-1)).toBe('"ordering-newer"');
  }
  // A fresh parser/role state accepts an equal-time message-id reissue.
  body = advanced(
    original.replace(first, newer.replace("review-newer-message", "legitimate-reissue")),
  );
  const restarted = harness("au-nsw-rfs-alerts", () => new Response(body));
  expect((await restarted.poll(later(T, 63))).error).toBeUndefined();
  const renewed = await read();
  expect(renewed.instruction).toEqual(before.instruction);
  expect(renewed.freshness.expiresAt).toBe("2026-11-09T10:10:30.000Z");
  // Repeated retained bytes cannot renew expiry; only a verified new envelope can.
  delete restarted.roles.lastFetchedAt["alerts"];
  const requestsBefore = restarted.requested.length;
  const repeated = await restarted.poll(later(T, 64));
  expect(repeated.notDue).toBeUndefined();
  expect(repeated.error).toBeUndefined();
  expect(restarted.requested).toHaveLength(requestsBefore + 1);
  expect((await read()).freshness).toEqual(renewed.freshness);
  const stable = await durable();
  body = body.replace(/<expires>[^<]+/, "<expires>2026-11-11T20:10:30+11:00");
  delete restarted.roles.lastFetchedAt["alerts"];
  expect((await restarted.poll(later(T, 65))).error).toMatch(/RFS ordering/);
  expect(await durable()).toEqual(stable);
  body = advanced(body, "2026-11-09T20:10:45+11:00");
  delete restarted.roles.lastFetchedAt["alerts"];
  expect((await restarted.poll(later(T, 66))).error).toBeUndefined();
  expect((await read()).freshness.expiresAt).toBe("2026-11-09T10:10:45.000Z");
  // Two already-parsed generations commit under the same publication lock.
  const at = later(T, 67);
  const parsed = (xml: string) =>
    formatOf(h.feed).parse(
      h.feed,
      { alerts: [Buffer.from(xml)] },
      { fetchedAt: at, cadenceSec: 60, reference: {} },
    );
  const olderParsed = parsed(body);
  const newerParsed = parsed(
    advanced(
      body
        .replaceAll("20:10:00+11:00", "20:11:00+11:00")
        .replace("REVIEW NEWER SAFETY INSTRUCTION", "CONCURRENT NEWEST"),
      "2026-11-09T20:11:15+11:00",
    ),
  );
  const [attempt] = await sql<
    { id: number }[]
  >`SELECT id FROM conditions.source_poll_attempt WHERE source = ${h.feed.id} ORDER BY id DESC LIMIT 1`;
  const commit = (output: typeof olderParsed) =>
    publishSituations(sql, h.feed, {
      situations: output.situations.map((d) => stampAttribution(d, h.feed, new Date(at))),
      nswRfsOrdering: output.nswRfsOrdering,
      situationsComplete: false,
      rejected: 0,
      poll: { id: attempt!.id, at },
      now: at,
      durationMs: 1,
      model: { registry, instanceId: "test.local" },
    });
  const raced = await Promise.allSettled([commit(olderParsed), commit(newerParsed)]);
  expect(raced[1]!.status).toBe("fulfilled");
  expect(JSON.stringify((await read()).instruction)).toContain("CONCURRENT NEWEST");
  const newestRows = await rows();
  const newestClock = await durable();
  const reversed = await Promise.allSettled([
    commit(newerParsed),
    commit(olderParsed),
    commit(newerParsed),
  ]);
  expect(reversed.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  expect(await rows()).toEqual(newestRows);
  expect(await durable()).toEqual(newestClock);
  // Model refusal rolls back even the candidate clock written earlier in the transaction.
  const invalid = parsed(
    advanced(body.replaceAll("20:10:00+11:00", "20:11:30+11:00"), "2026-11-09T20:11:45+11:00"),
  );
  invalid.situations[0]!["kind"] = "invalid-kind";
  await expect(commit(invalid)).rejects.toThrow(/model rejected/);
  expect(await durable()).toEqual(newestClock);
  expect(await rows()).toEqual(newestRows);
  // Receipt persists after ordinary sweep and physical history/row removal.
  await sweepRecords(sql, {
    now: "2026-11-09T11:00:00Z",
    registry,
    instanceId: "test.local",
    maxAgeSec: 3600,
    historyDays: 90,
  });
  await sql`DELETE FROM conditions.situation WHERE source_id = ${h.feed.id}`;
  body = advanced(original, "2026-11-09T20:11:00+11:00");
  const afterSweep = harness("au-nsw-rfs-alerts", () => new Response(body));
  expect((await afterSweep.poll(later(T, 67))).error).toMatch(/RFS ordering/);
  expect(await afterSweep.live()).toEqual([]);
  // Fully validated expired dispositions retain their own newer incident clock.
  const expired = newer
    .replaceAll("20:10:00+11:00", "20:11:30+11:00")
    .replace(/<expires>[^<]+/, "<expires>2026-11-09T20:11:40+11:00");
  body = advanced(original.replace(first, expired), "2026-11-09T20:11:45+11:00");
  delete afterSweep.roles.lastFetchedAt["alerts"];
  expect((await afterSweep.poll(later(T, 68))).error).toBeUndefined();
  const terminalClock = await durable();
  body = advanced(
    original.replace(
      first,
      expired
        .replace("<severity>Minor</severity>", "<severity>invalid</severity>")
        .replace("<severity>Moderate</severity>", "<severity>invalid</severity>"),
    ),
    "2026-11-09T20:12:00+11:00",
  );
  // Invalid native fields must fail even though this incident has expired.
  body = body.replace(/<severity>[^<]+/, "<severity>invalid");
  delete afterSweep.roles.lastFetchedAt["alerts"];
  expect((await afterSweep.poll(later(T, 69))).error).toBeDefined();
  expect(await durable()).toEqual(terminalClock);
  body = advanced(original.replace(first, newer), "2026-11-09T20:12:00+11:00");
  delete afterSweep.roles.lastFetchedAt["alerts"];
  expect((await afterSweep.poll(later(T, 70))).error).toMatch(/RFS ordering/);
  expect(await durable()).toEqual(terminalClock);
});
