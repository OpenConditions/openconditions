import {
  type CatalogFeed,
  createFetchState,
  type FeedDefinition,
  type LookupFn,
} from "@openconditions/ingest-framework";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { FeedMetrics } from "../feed-metrics.js";
import { createRoleState, type RunResult } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { permittedFeed } from "./helpers/catalog.js";
import {
  registry,
  seedBulkSituations,
  situationDraft,
  writeSituations,
} from "./helpers/situations.js";

let db: TestDatabase;
let sql: postgres.Sql;
let app: ReturnType<typeof Fastify>;
const AT = "at=2026-09-06T10:00:00Z";
const TOKEN = "cifs-operator-token-01234567890123456789";

const LINE_LOCATION = {
  geometry: {
    type: "LineString",
    coordinates: [
      [9.18, 48.78],
      [9.19, 48.79],
    ],
  },
  extent: "linear",
  geometryOrigin: "source",
  fuzziness: "exact",
  roads: [{ name: [{ lang: "de", text: "B10 Stuttgart" }] }],
  direction: { value: "positive", basis: "geometry" },
};

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  app = Fastify();
  registerScope(app, TOKEN);
  registerApiRoutes(app, sql, { registry });
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await db?.close();
});
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation CASCADE`;
});

const seed = (count: number) => seedBulkSituations(sql, count, { location: LINE_LOCATION });

const xmlIncidentIds = (body: string) =>
  [...body.matchAll(/<incident id="([^"]+)"/g)].map((m) => m[1]);

describe("complete public CIFS feeds", () => {
  it("reads beyond a full internal page in both XML and JSON without pagination links", async () => {
    await seed(5001);
    const xmlRes = await app.inject(`/cifs.xml?${AT}`);
    expect(xmlRes.statusCode).toBe(200);
    expect(xmlRes.headers["content-type"]).toContain("application/xml");
    const xmlIds = xmlIncidentIds(xmlRes.body);
    expect(xmlIds).toHaveLength(5001);
    expect(xmlIds.at(0)).toBe("oc:situation:de-autobahn-events:item-00001");
    expect(xmlIds.at(-1)).toBe("oc:situation:de-autobahn-events:item-05001");
    expect(xmlRes.headers["link"]).toBeUndefined();

    const jsonRes = await app.inject(`/cifs.json?${AT}`);
    expect(jsonRes.statusCode).toBe(200);
    expect(jsonRes.headers["content-type"]).toContain("application/json");
    const body = jsonRes.json() as { incidents: { id: string }[] };
    expect(body.incidents.map((i) => i.id)).toEqual(xmlIds);
  });

  it("refuses oversized selections (>20,000 candidates) with 413 JSON and Cache-Control: no-store", async () => {
    await seed(20001);
    for (const path of ["/cifs.xml", "/cifs.json"]) {
      const res = await app.inject(`${path}?${AT}`);
      expect(res.statusCode).toBe(413);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["content-type"]).toContain("application/json");
      expect(res.json()).toMatchObject({ error: expect.stringMatching(/narrow/i) });
    }
  });

  it("bounds UTF-8 bytes on both /cifs.xml and /cifs.json", async () => {
    await seed(1);
    await sql`UPDATE conditions.situation SET record = jsonb_set(record, '{location,roads}',
      jsonb_build_array(jsonb_build_object('ref', repeat('é', 17 * 1024 * 1024))))`;
    for (const path of ["/cifs.xml", "/cifs.json"]) {
      const res = await app.inject(`${path}?${AT}`);
      expect(res.statusCode).toBe(413);
      expect(res.headers["cache-control"]).toBe("no-store");
    }
  });

  it.each([
    "limit=1",
    "cursor=oc%3Asituation%3Ax%3Ay",
    "simplify=0.01",
    "from=2026-09-01T00:00:00Z",
    "to=2026-09-06T00:00:00Z",
  ])("rejects unsupported query controls (%s) on /cifs.xml and /cifs.json", async (query) => {
    for (const path of ["/cifs.xml", "/cifs.json"]) {
      const res = await app.inject(`${path}?${AT}&${query}`);
      expect(res.statusCode).toBe(400);
    }
  });

  it("keeps public licence and source restrictions even with the operator token", async () => {
    const source = "de-autobahn-events";
    const saDraft = situationDraft("sa", { location: LINE_LOCATION });
    await writeSituations(sql, source, [
      situationDraft("open", { location: LINE_LOCATION }),
      {
        ...saDraft,
        provenance: {
          ...(saDraft["provenance"] as Record<string, unknown>),
          attribution: { provider: "SA", license: "CC-BY-SA-4.0" },
        },
      },
    ]);
    await writeSituations(sql, "cifs-restricted", [
      situationDraft("secret", { location: LINE_LOCATION }, "cifs-restricted"),
    ]);
    await syncSources(sql, [
      {
        id: "cifs-restricted",
        domain: "roads",
        format: "autobahn",
        product: "events",
        tier: "authoritative",
        country: "DE",
        operator: "test",
        license: "CC0-1.0",
        attribution: "test",
        restricted: true,
        cadenceSec: 60,
        freshnessWindowSec: 3600,
      },
    ]);
    for (const headers of [{}, { authorization: `Bearer ${TOKEN}` }]) {
      const xmlRes = await app.inject({ url: `/cifs.xml?${AT}`, headers });
      expect(xmlRes.statusCode).toBe(200);
      expect(xmlIncidentIds(xmlRes.body)).toEqual(["oc:situation:de-autobahn-events:open"]);
      expect(xmlRes.headers["x-data-license"]).toBe("DL-DE-BY-2.0");

      const jsonRes = await app.inject({ url: `/cifs.json?${AT}`, headers });
      expect(jsonRes.statusCode).toBe(200);
      expect(
        (jsonRes.json() as { incidents: { id: string }[] }).incidents.map((i) => i.id),
      ).toEqual(["oc:situation:de-autobahn-events:open"]);
      expect(jsonRes.headers["x-data-license"]).toBe("DL-DE-BY-2.0");
    }
  });
});

describe("CIFS pipeline acquisition, TTL renewal, and withdrawal authority", () => {
  const fakeLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
  const CIFS_BODY = JSON.stringify({
    timestamp: "2026-09-06T09:55:00Z",
    incidents: [
      {
        id: "closure-1",
        type: "ROAD_CLOSED",
        subtype: "ROAD_CLOSED_CONSTRUCTION",
        description: "Bridge work",
        street: "B10 Stuttgart",
        polyline: "48.780000 9.180000 48.790000 9.190000",
        direction: "ONE_DIRECTION",
        starttime: "2026-09-06T08:00:00Z",
        endtime: "2026-09-07T08:00:00Z",
      },
    ],
  });

  function cifsFeed(id: string, over: Partial<CatalogFeed> = {}): CatalogFeed {
    const def: FeedDefinition = {
      operator: "test",
      qualifier: id,
      product: "events",
      name: "Test CIFS",
      format: "cifs",
      tier: "authoritative",
      license: "CC0-1.0",
      attribution: "Test CIFS",
      privacyUrl: "https://example.test/privacy",
      endpoints: { main: { url: `https://cifs.example.test/${id}.json`, cadenceSec: 60 } },
      freshnessWindowSec: 300,
    };
    return {
      ...permittedFeed(def, {
        domain: "roads",
        region: "de",
        file: "feeds/roads/de.jsonc",
        maintainers: [],
      }),
      id,
      ...over,
    };
  }

  it("renews retrieval TTL across HTTP 304s, fails closed on errors, reads on beside a malformed incident, and enforces withdrawal authority", async () => {
    const feed = cifsFeed("de-test-cifs-partial");
    let mode: "ok" | "not_modified" | "server_error" | "malformed" | "string_status_503" | "empty" =
      "ok";
    let lastIfNoneMatch: string | null = null;

    const fakeFetch = async (
      _input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      lastIfNoneMatch = new Headers(init?.headers).get("if-none-match");
      if (mode === "ok") {
        return new Response(CIFS_BODY, { status: 200, headers: { ETag: '"v1"' } });
      }
      if (mode === "not_modified") {
        return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
      }
      if (mode === "server_error") {
        return new Response("upstream down", { status: 500 });
      }
      if (mode === "malformed") {
        return new Response(
          JSON.stringify({
            incidents: [
              JSON.parse(CIFS_BODY).incidents[0],
              {
                id: "bad",
                type: "NO_SUCH_TYPE",
                description: "bad",
                street: "B10",
                polyline: "48.78 9.18 48.79 9.19",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (mode === "string_status_503") {
        return new Response(JSON.stringify({ status: "503", incidents: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
    };

    function poller(source: CatalogFeed) {
      const roles = createRoleState();
      const fetchState = createFetchState();
      return (iso: string) =>
        runSource(source, {
          sql,
          fetch: fakeFetch,
          fetchState,
          lookup: fakeLookup,
          roles,
          now: () => iso,
        });
    }
    const pollAt = poller(feed);
    async function expectLive(source: CatalogFeed, expiry?: string) {
      const rows = await sql<{ id: string; expires_at: Date; tombstoned_at: Date | null }[]>`
        SELECT id, expires_at, tombstoned_at FROM conditions.situation WHERE source_id=${source.id}`;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.tombstoned_at).toBeNull();
      if (expiry) expect(rows[0]!.expires_at.toISOString()).toBe(expiry);
      return rows[0]!.id;
    }

    // 1. Initial 200 lands closure with expiresAt = T0 + 300s (10:05:00Z)
    const r1 = await pollAt("2026-09-06T10:00:00Z");
    expect(r1.error).toBeUndefined();
    expect(r1.count).toBe(1);
    await expectLive(feed, "2026-09-06T10:05:00.000Z");

    // 2. Repeated 304s crossing the original TTL (10:03 then 10:06) advance expiresAt so the closure stays visible
    mode = "not_modified";
    await pollAt("2026-09-06T10:03:00Z");
    expect(lastIfNoneMatch).toBe('"v1"');
    await pollAt("2026-09-06T10:06:00Z");
    await expectLive(feed, "2026-09-06T10:11:00.000Z");

    const servedAfter304 = await app.inject(
      "/cifs.json?at=2026-09-06T10:06:00Z&source=de-test-cifs-partial",
    );
    expect(servedAfter304.statusCode).toBe(200);
    expect((servedAfter304.json() as { incidents: { id: string }[] }).incidents).toHaveLength(1);

    // 3. Failed 500 poll does NOT withdraw or extend expiresAt
    mode = "server_error";
    const rFail = await pollAt("2026-09-06T10:08:00Z");
    expect(rFail.outcome).toBe("failed");
    await expectLive(feed, "2026-09-06T10:11:00.000Z");

    // 4. Beside a malformed incident the other one is read, and renewed like after any answer
    mode = "malformed";
    const rBad = await pollAt("2026-09-06T10:09:00Z");
    expect(rBad.error).toBeUndefined();
    await expectLive(feed, "2026-09-06T10:14:00.000Z");

    // 4b. It came without a validator, so the one of an earlier body is asked with no more
    mode = "ok";
    const rRecover = await pollAt("2026-09-06T10:10:00Z");
    expect(lastIfNoneMatch).toBeNull();
    expect(rRecover.error).toBeUndefined();
    await expectLive(feed, "2026-09-06T10:15:00.000Z");

    // 5. Empty 200 poll on default partial CIFS does NOT withdraw existing closure
    mode = "empty";
    //    and counts as the outcome stored for it
    const metrics = new FeedMetrics();
    metrics.schedule(feed);
    const meteredPoll = async (source: CatalogFeed, run: () => Promise<RunResult>) => {
      const finish = metrics.startPoll(source);
      const result = await run();
      finish(result);
      const [stored] = await sql<{ outcome: string }[]>`
        SELECT outcome FROM conditions.source_poll_attempt
        WHERE source = ${source.id} ORDER BY id DESC LIMIT 1`;
      expect(result.outcome).toBe(stored!.outcome);
      return result;
    };
    const polls = async (source: CatalogFeed, outcome: string) =>
      (await metrics.registry.metrics())
        .split("\n")
        .find(
          (l) =>
            l.startsWith("openconditions_feed_poll_total{") &&
            l.includes(`feed="${source.id}"`) &&
            l.includes(`outcome="${outcome}"`),
        )
        ?.split(" ")
        .at(-1);
    const partialEmpty = await meteredPoll(feed, () => pollAt("2026-09-06T10:11:00Z"));
    expect(partialEmpty.error).toBeUndefined();
    expect(partialEmpty).toMatchObject({ outcome: "changed", deleted: 0 });
    expect(await polls(feed, "changed")).toBe("1");
    expect(await polls(feed, "complete_empty")).toBeUndefined();
    await expectLive(feed);

    // 6. Qualified complete CIFS feed refuses HTTP 200 failure envelopes (including string "503")
    //    and only withdraws on a recognized empty 200 snapshot it repeats for ten minutes
    const completeFeed = cifsFeed("de-test-cifs-complete", {
      snapshot: { completeness: "complete" },
    });
    const pollComplete = poller(completeFeed);
    mode = "ok";
    const seeded = await pollComplete("2026-09-06T10:00:00Z");
    expect(seeded.error).toBeUndefined();
    expect(seeded).toMatchObject({ outcome: "changed", count: 1 });
    mode = "string_status_503";
    const rStatus503 = await pollComplete("2026-09-06T10:01:00Z");
    expect(rStatus503.error).toBeDefined();
    const heldId = await expectLive(completeFeed);

    mode = "empty";
    for (const minute of ["02", "07"]) {
      const held = await pollComplete(`2026-09-06T10:${minute}:00Z`);
      expect(held.error).toMatch(/shrank from 1 to 0/);
      await expectLive(completeFeed);
    }
    const completeEmpty = await meteredPoll(completeFeed, () =>
      pollComplete("2026-09-06T10:12:00Z"),
    );
    expect(completeEmpty.error).toBeUndefined();
    expect(completeEmpty).toMatchObject({ outcome: "complete_empty", deleted: 1 });
    expect(await polls(completeFeed, "complete_empty")).toBe("1");
    const rows =
      await sql`SELECT id, tombstoned_at, tombstone_reason FROM conditions.situation WHERE source_id = ${completeFeed.id}`;
    expect(rows).toEqual([
      {
        id: heldId,
        tombstoned_at: new Date("2026-09-06T10:12:00Z"),
        tombstone_reason: "withdrawn",
      },
    ]);
  });
});
