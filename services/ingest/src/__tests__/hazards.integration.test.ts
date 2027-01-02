import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretsKey } from "@openconditions/core/server";
import { malformedInfo, revisionCycle } from "@openconditions/hazards/test/nsw-rfs";
import {
  type CatalogFeed,
  type LookupFn,
  type OAuthGrants,
  unzipEntries,
} from "@openconditions/ingest-framework";
import { buildZip } from "@openconditions/ingest-framework/test/zip";
import {
  ensureObservationPartitions,
  requestRawPurges,
  retentionClasses,
  sweepRecords,
  syncSources,
} from "@openconditions/storage";
import { TEST_SECRETS_KEY, type TestDatabase } from "@openconditions/test-database";
import Fastify, { type FastifyInstance } from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { decode } from "../importers/decode.js";
import { importers } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";
import { createOAuthGrants, pgOAuthGrantStore } from "../oauth-grants.js";
import { readCheckpoint } from "../pipeline/checkpoint.js";
import { plainPayloads } from "../pipeline/facts.js";
import { publishSituations, stampAttribution } from "../pipeline/publish.js";
import { createRoleState, type RunResult } from "../pipeline/run.js";
import { createRawArchive, type RawArchive } from "../raw/archive.js";
import { endAttempts, pollOf, runSource, withdrawAtWrite } from "./helpers/authority.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";
import { testImporters } from "./helpers/importers.js";
import { startOutboxDatabase } from "./helpers/outbox-database.integration.js";
import { readWholeOutbox } from "./helpers/read-outbox.js";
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

beforeAll(async () => {
  db = await startOutboxDatabase("hazards.integration.test.ts");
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
  source: string | CatalogFeed,
  serve: (url: string, init?: RequestInit) => Response | Promise<Response>,
  grants?: OAuthGrants,
  raw?: RawArchive,
) {
  const feed: CatalogFeed = typeof source === "string" ? { ...repoFeed(source) } : source;
  const roles = createRoleState();
  const requested: string[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url instanceof Request ? url.url : url);
    requested.push(href);
    return serve(href, init);
  }) as typeof globalThis.fetch;
  const poll = (at: string, runner?: ImporterRunner): Promise<RunResult> => {
    clock = at;
    return runSource(feed, {
      sql,
      fetch,
      now: () => at,
      lookup: fakeLookup,
      model: { registry, instanceId: "test.local" },
      roles,
      ...(runner ? { importers: runner } : {}),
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

/** A zone of NWS with some shape. */
const zone = (url: string) => ({
  type: "Feature",
  geometry: {
    type: "Polygon",
    coordinates: [
      [
        [-87, 30],
        [-86, 30],
        [-86, 31],
        [-87, 30],
      ],
    ],
  },
  properties: { "@id": url },
});

/** What the status of a feed says is wrong. */
async function said(feed: CatalogFeed): Promise<string | null> {
  const [status] = await sql<{ error: string | null }[]>`
    SELECT last_error AS error FROM conditions.source_status WHERE source = ${feed.id}`;
  return status?.error ?? null;
}

async function get(url: string, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: "GET", url, headers });
  expect(res.statusCode).toBe(200);
  return res.json() as Rec;
}

const ids = (body: Rec) => (body["records"] as Rec[]).map((r) => String(r["id"]));

/** A zip of stored entries, as DWD's status zip holds its CAP files. */
function storedZip(entries: readonly { name: string; data: Buffer }[]): Buffer {
  return buildZip(entries.map((entry) => ({ ...entry, method: 0 })));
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

  it.each([0, 1])(
    "us-nws-alerts: a cancelled and a replaced warning end, %i of their zones dead",
    async (dead) => {
      const listed = JSON.parse(fixtureText("nws-alerts-active.json"));
      const of = (event: string) =>
        listed.features.find((f: Rec) => (f["properties"] as Rec)["event"] === event);
      const [watch, craft] = [of("Flood Watch"), of("Small Craft Advisory")];
      const update = structuredClone(craft);
      const { id, sender, sent } = craft.properties;
      Object.assign(update.properties, {
        id: `${id.slice(0, -5)}005.1`,
        messageType: "Update",
        sent: "2026-10-08T21:11:00+00:00",
        references: [{ "@id": craft.id, identifier: id, sender, sent }],
      });
      const next = {
        ...listed,
        features: [...listed.features.filter((f: Rec) => f !== watch && f !== craft), update],
      };
      const zones = listed.features.flatMap((f: Rec) => (f["properties"] as Rec)["affectedZones"]);
      const gone = new Set(zones.slice(0, dead));
      let body = listed;
      const nws = harness("us-nws-alerts", (url) => {
        if (!url.includes("/zones/")) return Response.json(body);
        return gone.has(url) ? notFound() : Response.json(zone(url));
      });
      await sql`DELETE FROM conditions.situation WHERE source_id = ${nws.feed.id}`;
      const T = "2026-10-08T21:20:00.000Z";
      expect((await nws.poll(T)).error).toBeUndefined();
      expect(await nws.live()).toHaveLength(5);

      body = next;
      expect(await nws.poll(later(T, 120))).toMatchObject({ outcome: "changed", deleted: 2 });
      const live = await nws.live();
      expect(live).toHaveLength(4);
      expect(live.filter((s) => s.endsWith(id) || s.endsWith(watch.properties.id))).toEqual([]);
      // What is missing is still said.
      if (dead === 0) expect(await said(nws.feed)).toBeNull();
      else expect(await said(nws.feed)).toContain("zones: 1/16 items failed");
    },
    60_000,
  );

  it("de-dwd-alerts: a warning ends although the shapes of its areas never came", async () => {
    const entries = unzipEntries(fixture("dwd-stat-mul.zip"), {
      maxEntries: 10,
      maxBytes: 1 << 20,
    });
    let zip = storedZip(entries);
    const dwd = harness("de-dwd-alerts", (url) =>
      url.startsWith("https://maps.dwd.de/")
        ? new Response(null, { status: 503 })
        : new Response(new Uint8Array(zip)),
    );
    const T = "2026-10-08T21:00:00.000Z";
    expect((await dwd.poll(T)).error).toBeUndefined();
    expect(await dwd.live()).toHaveLength(2);
    zip = storedZip(entries.filter((e) => !e.name.includes(".1791478140000.")));
    expect(await dwd.poll(later(T, 300))).toMatchObject({ outcome: "changed", deleted: 1 });
    expect(await dwd.live()).toHaveLength(1);
    expect(await said(dwd.feed)).toMatch(/^areas: .*left out/);
    await sql`DELETE FROM conditions.situation WHERE source_id = ${dwd.feed.id}`;
  }, 60_000);

  const nwsWarnings = async (T: string) => {
    let body = JSON.parse(fixtureText("nws-alerts-active.json"));
    const nws = harness("us-nws-alerts", (url) =>
      Response.json(url.includes("/zones/") ? zone(url) : body),
    );
    await sql`DELETE FROM conditions.situation WHERE source_id = ${nws.feed.id}`;
    expect((await nws.poll(T)).error).toBeUndefined();
    expect(await nws.live()).toHaveLength(5);
    return {
      ...nws,
      lists: (change: (f: Rec, i: number) => Rec[]) => {
        body = { ...body, features: body.features.flatMap(change) };
      },
    };
  };

  it("us-nws-alerts: warnings stay in force while NWS lists them in a shape nobody can read", async () => {
    const T = "2026-10-08T21:30:00.000Z";
    const nws = await nwsWarnings(T);
    const before = await nws.live();
    nws.lists((f, i) =>
      i === 0 ? [f] : [{ ...f, properties: { ...(f["properties"] as Rec), sent: null } }],
    );
    for (const minute of [2, 6, 12, 14, 20]) {
      expect((await nws.poll(later(T, minute * 60))).error, `${minute} min`).toBeUndefined();
      expect(await nws.live()).toEqual(before);
      expect(await said(nws.feed)).toMatch(/^5 entries .* 4 stored situation\(s\) they name stand/);
    }
    // One that leaves the list is over at once, and one past its own end as ever.
    nws.lists((f, i) => (i === 1 ? [] : [f]));
    await nws.poll(later(T, 22 * 60));
    expect((await nws.live()).length).toBeLessThan(5);
  }, 60_000);

  it("us-nws-alerts: warnings stay in force until NWS has said for ten minutes that it lists none", async () => {
    const T = "2026-10-08T21:53:00.000Z";
    const nws = await nwsWarnings(T);
    nws.lists(() => []);
    for (const minute of [2, 4, 6, 8, 10]) {
      const why = /shrank from 5 to 0 situations/;
      expect((await nws.poll(later(T, minute * 60))).error, `${minute} min`).toMatch(why);
      expect(await nws.live()).toHaveLength(5);
      expect(await said(nws.feed)).toMatch(why);
    }
    expect((await nws.poll(later(T, 720))).error).toBeUndefined();
    expect(await nws.live()).toEqual([]);
    expect(await said(nws.feed)).toBeNull();
  }, 60_000);

  it("de-dwd-alerts: the last warning ends ten minutes after it left the list, and at once when cancelled or over", async () => {
    const entries = unzipEntries(fixture("dwd-stat-mul.zip"), {
      maxEntries: 10,
      maxBytes: 1 << 20,
    });
    const gusts = entries.find((e) => e.name.includes(".1791478140000."))!;
    let zip = storedZip([gusts]);
    const dwd = harness("de-dwd-alerts", () => new Response(new Uint8Array(zip)));
    const T = "2026-10-08T18:00:00.000Z";
    const one = async (at: string) => {
      zip = storedZip([gusts]);
      expect((await dwd.poll(at)).error).toBeUndefined();
      expect(await dwd.live()).toHaveLength(1);
    };

    await one(T);
    zip = storedZip([]);
    for (const minute of [5, 10]) {
      expect((await dwd.poll(later(T, minute * 60))).error).toMatch(/shrank from 1 to 0/);
      expect(await dwd.live()).toHaveLength(1);
    }
    expect(await dwd.poll(later(T, 900))).toMatchObject({ outcome: "complete_empty", deleted: 1 });
    expect(await dwd.live()).toEqual([]);

    await one(later(T, 1200));
    const xml = gusts.data.toString("utf8");
    const [identifier, sender, sent] = ["identifier", "sender", "sent"].map(
      (tag) => xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))![1]!,
    );
    const cancel = xml
      .replace(identifier!, `${identifier}.cancel`)
      .replace(/<msgType>[^<]*/, "<msgType>Cancel")
      .replace(/<references>[^<]*<\/references>/, "")
      .replace(/<info>[\s\S]*<\/info>/, `<references>${sender},${identifier},${sent}</references>`);
    zip = storedZip([{ name: "cancel.xml", data: Buffer.from(cancel) }]);
    expect((await dwd.poll(later(T, 1500))).error).toBeUndefined();
    expect(await dwd.live()).toEqual([]);

    await one(later(T, 1800));
    const [{ over }] = await sql<[{ over: Date }]>`
      SELECT expires_at AS over FROM conditions.situation
       WHERE source_id = ${dwd.feed.id} AND tombstoned_at IS NULL`;
    zip = storedZip([]);
    expect((await dwd.poll(later(over.toISOString(), 60))).error).toBeUndefined();
    expect(await dwd.live()).toEqual([]);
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

  /** The disabled Datamart definition on a server that allows its directory walk. */
  function mirroredEccc(): CatalogFeed {
    const feed = repoFeed("ca-eccc-alerts");
    const index = feed.endpoints["index"]!;
    const urls = index.urls!.map((url) => url.replace("dd.weather.gc.ca", "dd.example.org"));
    return {
      ...feed,
      disabled: undefined,
      endpoints: { ...feed.endpoints, index: { ...index, urls } },
    };
  }

  /** The captured Datamart day of 2026-10-08; `today` replaces its day listing. The other days do not exist (404). */
  function ecccHarness(today: () => string, otherDay = notFound) {
    const root = "https://dd.example.org/20261008/WXO-DD/alerts/cap/20261008/";
    const listing = (name: string) =>
      new Response(fixture(`eccc-datamart/${name}`), { headers: { "content-type": "text/html" } });
    return harness(mirroredEccc(), (url) => {
      if (url === root) return new Response(today(), { headers: { "content-type": "text/html" } });
      if (url === `${root}CWTO/`) return listing("office.txt");
      if (url === `${root}CWTO/18/`) return listing("hour-18.txt");
      if (url === `${root}CWTO/19/`) return listing("hour-19.txt");
      const file = url.slice(url.lastIndexOf("/") + 1);
      return file.endsWith(".cap") ? new Response(fixture(`eccc-datamart/${file}`)) : otherDay();
    });
  }

  const ECCC_CHAIN = [
    "oc:situation:ca-eccc-alerts:urn:oid:2.49.0.1.124.1129882422.2026",
    "oc:situation:ca-eccc-alerts:urn:oid:2.49.0.1.124.1129882422.2026#2",
  ];

  it("a CAP feed walked through listings: a Datamart walk whose every message expired publishes zero alerts", async () => {
    const eccc = ecccHarness(() => fixtureText("eccc-datamart/day.txt"));
    const T = "2026-10-08T22:00:00.000Z";
    expect((await eccc.poll(T)).error).toBeUndefined();
    // Three messages of one chain: the latest stands for the warning, one
    // situation per hazard it warns of.
    expect(await eccc.live()).toEqual(ECCC_CHAIN);
    // The days walked: the day before yesterday, yesterday and today, asked for at once.
    expect(eccc.requested.filter((u) => /\/cap\/\d{8}\/$/.test(u)).sort()).toEqual([
      "https://dd.example.org/20261006/WXO-DD/alerts/cap/20261006/",
      "https://dd.example.org/20261007/WXO-DD/alerts/cap/20261007/",
      "https://dd.example.org/20261008/WXO-DD/alerts/cap/20261008/",
    ]);

    // The chain's last hazard expires at 22:58:31.
    const quiet = await eccc.poll("2026-10-08T23:00:00.000Z");
    expect(quiet.error).toBeUndefined();
    expect(quiet.outcome).toBe("complete_empty");
    expect(quiet.deleted).toBe(2);
    expect(await eccc.live()).toEqual([]);
  }, 60_000);

  it("a CAP feed walked through listings: a day that never answered is no empty one", async () => {
    const eccc = ecccHarness(
      () => fixtureText("eccc-datamart/day.txt"),
      () => new Response(null, { status: 503 }),
    );
    const first = await eccc.poll("2026-10-08T23:00:00.000Z");
    expect([first.error, first.outcome]).toEqual([undefined, "changed"]);
    const [attempt] = await sql<{ error: string }[]>`
      SELECT error FROM conditions.source_poll_attempt WHERE source = 'ca-eccc-alerts'
       ORDER BY id DESC LIMIT 1`;
    expect(attempt!.error).toContain("2 of 3 URLs have not answered yet");
  }, 60_000);

  it("a CAP feed walked through listings: a day listing answered by a page without links keeps the last publication", async () => {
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

  const country = (id: string) => (id.includes(".0.FR.") ? "FR" : id.includes(".CH.") ? "CH" : "?");

  function meteoAlarmHarness() {
    const outage = { france: false, all: false };
    const source = harness("eu-meteoalarm-alerts", (url) => {
      if (
        (outage.all && url.includes("/api/v1/warnings/")) ||
        (outage.france && url.endsWith("/feeds-france"))
      ) {
        return new Response("upstream error", { status: 503 });
      }
      if (url.endsWith("/feeds-switzerland"))
        return new Response(fixture("meteoalarm-switzerland.json"));
      if (url.endsWith("/feeds-france")) return new Response(fixture("meteoalarm-france.json"));
      if (url.includes("/api/v1/warnings/")) return new Response('{"warnings":[]}');
      return new Response(fixture("meteoalarm-geocodes.json"));
    });
    return { ...source, outage };
  }

  it("eu-meteoalarm-alerts: served in the public scope, a NUTS3 area drawn through the aliases, its notice listed", async () => {
    const meteoalarm = meteoAlarmHarness();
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

  it("eu-meteoalarm-alerts: one country down costs that country only, five minutes after its last answer", async () => {
    const meteoalarm = meteoAlarmHarness();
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

    meteoalarm.outage.france = true;
    // France's answer of T stands in, whether the next poll begins a little early or late.
    for (const sec of [119.992, 240.008]) {
      expect(await meteoalarm.poll(later(T, sec))).toMatchObject({ deleted: 0 });
      expect(await served()).toEqual(["CH", "FR"]);
    }
    // Five minutes after it came its warnings are over, and no later poll brings them back.
    clock = later(T, 299);
    expect(await served()).toEqual(["CH", "FR"]);
    clock = later(T, 300);
    expect(await served()).toEqual(["CH"]);
    const gone = await meteoalarm.poll(later(T, 360));
    expect(gone.error).toBeUndefined();
    expect(gone.deleted).toBeGreaterThan(0);
    expect(await meteoalarm.poll(later(T, 480))).toMatchObject({ inserted: 0, deleted: 0 });
    clock = later(T, 500);
    expect(await served()).toEqual(["CH"]);
    expect((await meteoalarm.live()).every((id) => country(id) === "CH")).toBe(true);
  }, 60_000);

  it("eu-meteoalarm-alerts: an answer read once more makes no warning last longer, of one country or of all", async () => {
    const meteoalarm = meteoAlarmHarness();
    const T = "2026-10-08T15:00:00.000Z";
    /** Until when the warnings of a country are served, in seconds from T; each runs out long after. */
    const until = async () => {
      const rows = await sql<{ id: string; at: Date }[]>`
        SELECT id, expires_at AS at FROM conditions.situation
         WHERE source_id = ${meteoalarm.feed.id} AND tombstoned_at IS NULL`;
      const ends = new Map<string, number>();
      for (const { id, at } of rows) {
        const sec = (at.getTime() - Date.parse(T)) / 1000;
        ends.set(country(id), Math.max(ends.get(country(id)) ?? 0, sec));
      }
      return Object.fromEntries(ends);
    };
    const deadline = async () =>
      (
        await sql<{ records: string }[]>`
          SELECT records_until::text AS records FROM conditions.source_evidence
           WHERE source = ${meteoalarm.feed.id}`
      )[0]!.records;
    expect((await meteoalarm.poll(T)).error).toBeUndefined();
    expect(await until()).toEqual({ CH: 300, FR: 300 });

    // France's answer of T stands in, and goes on from when it was given.
    meteoalarm.outage.france = true;
    expect((await meteoalarm.poll(later(T, 120))).error).toBeUndefined();
    expect(await until()).toEqual({ CH: 420, FR: 300 });

    // A poll that fetches the shapes of the areas alone reads the warnings again.
    const stood = await deadline();
    delete meteoalarm.roles.lastFetchedAt["geocodes"];
    expect((await meteoalarm.poll(later(T, 180))).outcome).toBe("changed");
    expect(await until()).toEqual({ CH: 420, FR: 300 });
    expect(await deadline()).toBe(stood);

    // Every country fails while the shapes are fetched anew: that says nothing of any warning.
    meteoalarm.outage.all = true;
    delete meteoalarm.roles.lastFetchedAt["geocodes"];
    const outage = await meteoalarm.poll(later(T, 240));
    expect(outage).toMatchObject({ outcome: "failed", error: expect.stringMatching(/^alerts: /) });
    expect(await until()).toEqual({ CH: 420, FR: 300 });
    expect(await deadline()).toBe(stood);
    // Nor does the next poll take the old answers for ones that came since.
    expect(Object.keys(meteoalarm.roles.unaccepted)).toEqual(["geocodes"]);

    meteoalarm.outage.all = false;
    meteoalarm.outage.france = false;
    expect((await meteoalarm.poll(later(T, 360))).error).toBeUndefined();
    expect(await until()).toEqual({ CH: 660, FR: 660 });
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
      'OAuth2 grant eumetsat has no stored login: log in with "node dist/instance.js login eumetsat" in the ingest container',
    );
    expect(slstr.requested).toEqual([]);
    const [status] = await sql<{ last_error: string }[]>`
      SELECT last_error FROM conditions.source_status WHERE source = ${source}`;
    expect(status?.last_error).toContain("node dist/instance.js login eumetsat");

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
    expect(downloads()).toContain(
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
  it("holds the seventeen enabled feeds", () => {
    expect(HAZARDS.map((f) => f.id).sort()).toEqual([
      "ar-smn-alerts",
      "au-nsw-rfs-alerts",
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

interface StoredJma {
  areas: Record<string, { ended: boolean; warning: { area: string } }>;
  withheld: Record<string, { controlAt: string }>;
  initialization: { coverage: string; payloadHashes: string[] };
  [member: string]: unknown;
}

/** What a JMA source keeps between polls: its reader's state and the coverage the service states. */
async function jmaState(id: string): Promise<StoredJma> {
  const held = await readCheckpoint(sql, id);
  if (held === undefined) throw new Error(`${id} keeps no state`);
  expect(held.slot).toBe("hazards/jma-xml");
  return { ...JSON.parse(Buffer.from(held.data).toString("utf8")), ...held.coverage };
}

describe("JMA durable worker publication", () => {
  it("dispatches native reports, commits status and serves public API projections without CAP", async () => {
    const feed = repoFeed("jp-jma-quakes");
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
      model: { registry, instanceId: "test.local" },
      env: { OPENCONDITIONS_JMA_EGRESS_ID: "jma-api-test" },
      fetch: (async (input) => {
        requested.push(String(input));
        return new Response(String(input).includes("/data/") ? payload : index);
      }) as typeof fetch,
    };
    expect((await runSource(feed, deps)).count).toBe(1);
    // Over as it is reported: no current read lists it, a read of its day does.
    const ofItsDay =
      "domain=hazards&type=earthquake&from=2012-02-14T00:00:00Z&to=2012-02-15T00:00:00Z";
    expect(ids(await get("/situations?domain=hazards&type=earthquake"))).toEqual([]);
    const records = (await get(`/situations?${ofItsDay}`))["records"] as Rec[];
    const record = records.find((r) => (r["provenance"] as Rec)["sourceId"] === feed.id)!;
    expect(record).toBeDefined();
    expect(record["details"]).toMatchObject({
      jma: { messageUrl: message, infoKindVersion: "1.0_1" },
    });
    expect(record["details"]).not.toHaveProperty("cap");
    expect(record["details"]).not.toHaveProperty("magnitude");
    expect(
      (await app.inject({ url: `/situations/${encodeURIComponent(String(record["id"]))}` }))
        .statusCode,
    ).toBe(200);
    const geo = await get(`/situations.geojson?${ofItsDay}`);
    expect((geo["features"] as Rec[]).length).toBeGreaterThan(0);
    const sources = (await get("/sources"))["sources"] as Rec[];
    expect(sources.filter((s) => s["id"] === feed.id)).toHaveLength(1);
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
    const [before] = [{ value: await jmaState(feed.id) }];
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
    expect((await runSource(feed, deps)).error).toContain("office");
    const [after] = [{ value: await jmaState(feed.id) }];
    expect(after!.value).toEqual(before!.value);
    expect((await get(`/situations?${ofItsDay}`))["records"]).toHaveLength(1);

    // Withdrawn as it commits, a poll moves neither its state nor its status.
    clock = "2012-02-14T12:47:00Z";
    index = `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated></feed>`;
    const statusRow = () => sql`SELECT * FROM conditions.source_status WHERE source=${feed.id}`;
    const statusBefore = await statusRow();
    const restore = await withdrawAtWrite(sql, feed.id, "importer_checkpoint");
    try {
      expect(await runSource(feed, deps)).toMatchObject({ superseded: true, count: 0 });
    } finally {
      await restore();
    }
    const [kept] = [{ value: await jmaState(feed.id) }];
    expect(kept!.value).toEqual(before!.value);
    expect(await statusRow()).toEqual(statusBefore);
    const [last] =
      await sql`SELECT outcome FROM conditions.source_poll_attempt WHERE source=${feed.id} ORDER BY id DESC LIMIT 1`;
    expect(last!.outcome).toBe("superseded");
    expect((await runSource(repoFeed("jp-jma-alerts"), deps)).error).toContain("bootstrap");
  });
  it("serves complementary earthquake families and independent cancellations through the portable API", async () => {
    const feed = repoFeed("jp-jma-quakes");
    const event = "20091001134500";
    let payload = Buffer.alloc(0);
    let message = "";
    const deps = {
      sql,
      now: () => clock,
      lookup: fakeLookup,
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
      const id = encodeURIComponent(`oc:situation:${feed.id}:${event}`);
      return (await get(`/situations/${id}`))["record"] as Rec;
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
  });
  it("lets go of its documents with the right to keep them, and brings back nothing that had ended", async () => {
    const feed = repoFeed("jp-jma-quakes");
    const event = "20120214150000";
    await syncSources(sql, [feed]);
    const reports = new Map<string, Buffer>();
    const deps = {
      sql,
      now: () => clock,
      lookup: fakeLookup,
      model: { registry, instanceId: "test.local" },
      env: { OPENCONDITIONS_JMA_EGRESS_ID: "jma-api-test" },
      fetch: (async (input) => {
        const report = reports.get(String(input));
        const entries = [...reports.keys()].map(
          (u) => `<entry><id>${u}</id><link href="${u}"/></entry>`,
        );
        return new Response(
          report
            ? new Uint8Array(report)
            : `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated>${entries.join("")}</feed>`,
        );
      }) as typeof fetch,
    };
    const sent = (name: string, at: string) => {
      clock = at;
      const stamp = at.replace(/[-:TZ]/g, "").slice(0, 14);
      const url = `https://www.data.jma.go.jp/developer/xml/data/${stamp}_0_VXSE52_010000.xml`;
      const body = fixture(`jma/${name}.xml`)
        .toString()
        .replace(/<DateTime>[^<]+<\/DateTime>/, `<DateTime>${at}</DateTime>`)
        .replace(/<EventID>[^<]+<\/EventID>/, `<EventID>${event}</EventID>`)
        .replace("<Status>訓練</Status>", "<Status>通常</Status>");
      reports.set(url, Buffer.from(body));
      return url;
    };
    const live = () => sql`
      SELECT 1 FROM conditions.situation WHERE source_id = ${feed.id} AND tombstoned_at IS NULL
        AND record #>> '{provenance,recordId}' = ${event}`;
    const poll = async () => (await runSource(feed, deps)).error;
    sent("32-35_01_02_240613_VXSE52", "2012-02-14T15:00:00Z");
    expect(await poll()).toBeUndefined();
    expect(await live()).toHaveLength(1);
    const cancellation = sent("32-35_06_02_100915_VXSE52", "2012-02-14T15:02:00Z");
    expect(await poll()).toBeUndefined();
    expect(await live()).toHaveLength(0);

    const retain = async (grant: "yes" | "no") => {
      await sql`UPDATE conditions.source SET raw_retention = 'default', effective_policy =
          jsonb_set(effective_policy, '{permissions,retain}', ${sql.json(grant)})
        WHERE id = ${feed.id}`;
      await sql.begin((tx) => requestRawPurges(tx));
    };
    const before = await jmaState(feed.id);
    expect(JSON.stringify(before)).toContain("<Report");
    await retain("no");
    const bare = JSON.stringify(await jmaState(feed.id));
    expect(bare).not.toContain("<Report");
    expect(bare).toContain("2012-02-14T15:02:00Z");
    clock = "2012-02-14T15:04:00Z";
    await expect(poll()).rejects.toThrow("may be kept no longer");

    // Granted again, the index still lists the report the lost one had cancelled.
    await retain("yes");
    reports.delete(cancellation);
    clock = "2012-02-14T15:06:00Z";
    expect(await poll()).toBeUndefined();
    expect(await live()).toHaveLength(0);
  });
  it("publishes each warning family under an explicit incomplete contract and retains empty-index state", async () => {
    const feed = repoFeed("jp-jma-alerts");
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
    const records = (await get("/situations?domain=hazards"))["records"] as Rec[];
    const warnings = records.filter((r) => (r["provenance"] as Rec)["sourceId"] === feed.id);
    expect(new Set(warnings.map((r) => ((r["details"] as Rec)["jma"] as Rec)["family"]))).toEqual(
      new Set(cases.map((c) => c[0])),
    );
    for (const r of warnings) {
      expect((r["location"] as Rec)["geometry"]).toBeNull();
      expect(r["details"]).not.toHaveProperty("cap");
      expect(
        (await app.inject({ url: `/situations/${encodeURIComponent(String(r["id"]))}` }))
          .statusCode,
      ).toBe(200);
    }
    const [status] =
      await sql`SELECT last_outcome FROM conditions.source_status WHERE source=${feed.id}`;
    expect(status!.last_outcome).toBe("partial");
    const [initialized] = [{ value: await jmaState(feed.id) }];
    expect(initialized!.value.initialization).toMatchObject({
      source: feed.id,
      coverage: "incomplete",
      method: "rolling-index-observed-reports",
    });
    expect(initialized!.value.initialization.payloadHashes).toHaveLength(4);
    empty = true;
    clock = "2026-11-07T01:03:00Z";
    await runSource(feed, deps);
    const retained = await get("/situations?domain=hazards");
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
        const [before] = [{ value: await jmaState(feed.id) }];
        await runSource(feed, deps);
        const [after] = [{ value: await jmaState(feed.id) }];
        expect(Object.entries(after!.value.areas).filter(([k]) => k.includes("VPWW56"))).toEqual(
          Object.entries(before!.value.areas).filter(([k]) => k.includes("VPWW56")),
        );
        const unit = JSON.stringify(["VPWW56", "", "横浜地方気象台"]);
        expect(after!.value.withheld[unit]?.controlAt, suffix).toBe(clock);
        const listing = await get("/situations?domain=hazards&limit=1000");
        expect(publicLandslides(listing["records"] as Rec[])).toEqual(landslides);
        // Actual partner fixtures, including release, are withheld. The separate
        // synthetic JMA-only landslide remains the last-good public record.
        continue;
      }
      await runSource(feed, deps);
      const result = await get("/situations?domain=hazards&limit=1000");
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
    const released = await get("/situations?domain=hazards&limit=1000");
    const volcanoes = (released["records"] as Rec[]).filter(
      (r) => ((r["details"] as Rec)["jma"] as Rec | undefined)?.["family"] === "VFVO50",
    );
    expect(volcanoes.every((r) => ((r["details"] as Rec)["jma"] as Rec)["eventId"] !== "105")).toBe(
      true,
    );
    expect(volcanoes.some((r) => ((r["details"] as Rec)["jma"] as Rec)["eventId"] === "306")).toBe(
      true,
    );
    const [releaseState] = [{ value: await jmaState(feed.id) }];
    const volcanoTombstones = Object.values(
      releaseState!.value.areas as Record<string, { ended: boolean; warning: { area: string } }>,
    ).filter((a) => a.warning.area === "105");
    expect(volcanoTombstones.length).toBeGreaterThan(0);
    expect(volcanoTombstones.every((a) => a.ended)).toBe(true);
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
      const [held] = [{ value: await jmaState(feed.id) }];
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
      // A publication that fails at its very end takes state, status and records back with it.
      const [beforeRollback] = [{ value: await jmaState(feed.id) }];
      const publicBefore = await records();
      const outboxBefore = JSON.stringify((await readWholeOutbox(sql, clock)).orderedItems);
      const statusRow = () =>
        sql`SELECT last_success_at, last_outcome, active_event_count
              FROM conditions.source_status WHERE source=${feed.id}`;
      const statusBefore = await statusRow();
      clock = "2026-11-09T12:02:00Z";
      selected = new Map([
        [
          url("20261109120100"),
          body("2026-11-09T12:01:00Z", "<Text>Copyright Partner</Text>", true),
        ],
      ]);
      await sql`CREATE FUNCTION conditions.refuse_state() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'forced publication rollback'; END $$`;
      await sql`CREATE TRIGGER refuse_state BEFORE UPDATE ON conditions.importer_checkpoint
        FOR EACH ROW EXECUTE FUNCTION conditions.refuse_state()`;
      try {
        expect((await runSource(feed, deps)).error).toContain("forced publication rollback");
      } finally {
        await sql`DROP FUNCTION conditions.refuse_state() CASCADE`;
      }
      expect(await records()).toEqual(publicBefore);
      expect(JSON.stringify((await readWholeOutbox(sql, clock)).orderedItems)).toEqual(
        outboxBefore,
      );
      const [statusAfter] = await statusRow();
      expect(statusAfter).toMatchObject({ last_success_at: statusBefore[0]!.last_success_at });
      expect(await jmaState(feed.id)).toEqual(beforeRollback!.value);
      // What it downloaded was paid for and stays; the next poll goes on from the old state.
      const keptReport = await sql`
        SELECT 1 FROM conditions.jma_download WHERE url = ${url("20261109120100")}`;
      expect(keptReport).toHaveLength(1);
      await runSource(feed, deps);
      expect(Object.values((await jmaState(feed.id)).withheld)).toEqual([
        expect.objectContaining({ controlAt: "2026-11-09T12:01:00Z" }),
      ]);
      expect(await records()).toEqual(mixed);
      await api.close();
      await sql`DELETE FROM conditions.jma_download`;
    },
  );
  it("withholds uncleared native material before state, public projections, federation and raw archive", async () => {
    const feed = { ...repoFeed("jp-jma-quakes"), id: "jp-jma-rights", disabled: undefined };
    await syncSources(sql, [feed]);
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
      model: { registry, instanceId: "test.local" },
      env: { OPENCONDITIONS_JMA_EGRESS_ID: "rights-test" },
      fetch: fetcher as typeof fetch,
    };
    // Whatever a refused poll journalled would come after what is there now.
    const { end } = await readWholeOutbox(sql, clock);
    await runSource(feed, deps);
    const ofItsDay = "domain=hazards&limit=1000&from=2012-02-14T00:00:00Z&to=2012-02-15T00:00:00Z";
    const listing = (await api.inject({ url: `/situations?${ofItsDay}` })).json() as Rec;
    const record = (listing["records"] as Rec[]).find(
      (r) => (r["provenance"] as Rec)["sourceId"] === feed.id,
    )!;
    expect(record).toBeDefined();
    expect(JSON.stringify(record)).toContain(feed.attribution);
    const urls = [
      `/situations?${ofItsDay}`,
      `/situations.geojson?${ofItsDay}`,
      `/situations/${encodeURIComponent(String(record["id"]))}`,
    ];
    const before = await Promise.all(urls.map(async (url) => (await api.inject({ url })).json()));
    const [state] = [{ value: await jmaState(feed.id) }];
    const exported = await readWholeOutbox(sql, clock, end);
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
      expect((await runSource(feed, deps)).error).toContain(`JMA: ${refusal}`);
      expect(fetcher.mock.calls.map(([url]) => String(url))).toContain(message);
      const [after] = [{ value: await jmaState(feed.id) }];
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
      expect(await readWholeOutbox(sql, clock, end)).toEqual(exported);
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
    await runSource(quakes, deps);
    await runSource(alerts, deps);
    const records = (await get("/situations?domain=hazards&limit=1000&from=2026-11-09T00:00:00Z"))[
      "records"
    ] as Rec[];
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
    const [state] = [{ value: await jmaState(alerts.id) }];
    expect(state!.value.initialization.coverage).toBe("incomplete");
    // Fresh invocation reuses persisted payloads and retains the original fetch clock.
    clock = "2026-11-09T11:20:01Z";
    await runSource(alerts, { ...deps });
    for (const u of payloads.keys()) expect(calls.filter((c) => c === u)).toHaveLength(1);
    const sources = (await get("/sources"))["sources"] as Rec[];
    for (const feed of [quakes, alerts])
      expect(sources.filter((source) => source["id"] === feed.id)).toHaveLength(1);
    await get("/situations.geojson?domain=hazards");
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
      const child = testImporters();
      const dispatched = vi.spyOn(child, "run");
      try {
        const first = await rfs.poll(later(T, 1), child);
        expect(first.error).toBeUndefined();
        expect(dispatched).toHaveBeenCalledOnce();
        expect(dispatched.mock.calls[0]![1].invoke).toMatchObject({ feed: { id: rfs.feed.id } });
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
  expect(b.error).toMatch(/an answer of .* after one of/);
  const after = await read();

  expect(after).toEqual(before);
  const durable = async () =>
    sql`SELECT * FROM conditions.report_clock WHERE source_id = ${h.feed.id} ORDER BY item_id`;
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
    expect((await h.poll(later(T, 62))).error).toMatch(/an answer of|conflicting item/);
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
  expect((await restarted.poll(later(T, 65))).error).toMatch(/an answer of|conflicting item/);
  expect(await durable()).toEqual(stable);
  body = advanced(body, "2026-11-09T20:10:45+11:00");
  delete restarted.roles.lastFetchedAt["alerts"];
  expect((await restarted.poll(later(T, 66))).error).toBeUndefined();
  expect((await read()).freshness.expiresAt).toBe("2026-11-09T10:10:45.000Z");
  // Two already-parsed generations commit under the same publication lock.
  const at = later(T, 67);
  const parsed = async (xml: string) => {
    const { output } = await decode(importers(), {
      feed: h.feed,
      mode: "full",
      facts: { fetchedAt: at },
      payloads: plainPayloads({ alerts: [Buffer.from(xml)] }),
    });
    return output;
  };
  const olderParsed = await parsed(body);
  const newerParsed = await parsed(
    advanced(
      body
        .replaceAll("20:10:00+11:00", "20:11:00+11:00")
        .replace("REVIEW NEWER SAFETY INSTRUCTION", "CONCURRENT NEWEST"),
      "2026-11-09T20:11:15+11:00",
    ),
  );
  const commit = async (output: typeof olderParsed) =>
    publishSituations(sql, h.feed, {
      situations: output.situations.map((d) => stampAttribution(d, h.feed, new Date(at))),
      clocks: output.clocks,
      whole: false,
      rejected: 0,
      poll: await pollOf(sql, h.feed, at),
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
  const invalid = await parsed(
    advanced(body.replaceAll("20:10:00+11:00", "20:11:30+11:00"), "2026-11-09T20:11:45+11:00"),
  );
  invalid.situations[0]!["kind"] = "invalid-kind";
  await expect(commit(invalid)).rejects.toThrow(/rejected record refuses/);
  expect(await durable()).toEqual(newestClock);
  expect(await rows()).toEqual(newestRows);
  await endAttempts(sql, h.feed.id);
  // Receipt persists after ordinary sweep and physical history/row removal.
  await sweepRecords(sql, {
    now: "2026-11-09T11:00:00Z",
    registry,
    instanceId: "test.local",
    historyDays: 90,
  });
  await sql`DELETE FROM conditions.situation WHERE source_id = ${h.feed.id}`;
  body = advanced(original, "2026-11-09T20:11:00+11:00");
  const afterSweep = harness("au-nsw-rfs-alerts", () => new Response(body));
  expect((await afterSweep.poll(later(T, 67))).error).toMatch(/an answer of|conflicting item/);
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
  expect((await afterSweep.poll(later(T, 70))).error).toMatch(/an answer of|conflicting item/);
  expect(await durable()).toEqual(terminalClock);
});
