import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { geonetDraft } from "@openconditions/hazards";
import type { LookupFn } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  eraseRecord,
  liftRecord,
  sweepRecords,
  syncSources,
  writeSnapshot,
} from "@openconditions/storage";
import {
  createTestDatabase,
  guardPublications,
  type TestDatabase,
} from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { sourcesOf } from "../api/sources.js";
import type { ImporterRunner } from "../importers/runner.js";
import { createRoleState } from "../pipeline/run.js";
import { createRawArchive } from "../raw/archive.js";
import { runSource, withdrawAtWrite } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { testImporters } from "./helpers/importers.js";

const root = new URL("../../../../", import.meta.url).pathname;
const feed = repoFeed("nz-geonet-quakes");
const registry = productionRegistry();
let rawDir: string;
const EVENT = "2026p837394";
const ID = `oc:situation:nz-geonet-quakes:${EVENT}`;
const capturedXml = readFileSync(
  `${root}packages/hazards/src/__tests__/fixtures/geonet/event.xml`,
  "utf8",
);
const captured = JSON.parse(
  readFileSync(`${root}packages/hazards/src/__tests__/fixtures/geonet/history.geojson`, "utf8"),
).features[0];
const feature = structuredClone(captured);
let xml = capturedXml;
let exactXml: string | undefined;
let historyRows: unknown[] = [];
let recent = true;
let malformedDiscovery = false;
let noData = false;
let xmlMissing = false;
let noDetail = false;
let outage = false;
/** Further lines of the catalogue's list. */
let aftershocks: string[] = [];
/** Whether the catalogue names the event as updated since the last poll. */
let named = true;
const stampRevision = (clock: string) => {
  feature.properties.modificationTime = clock;
  xml = xml.replace(
    /(<scs:modificationTime[^>]*>)[^<]*(<\/scs:modificationTime>)/g,
    `$1${clock}$2`,
  );
};
const HEADER =
  "#EventID | Time | Latitude | Longitude | Depth/km | Author | Catalog | Contributor | ContributorID | MagType | Magnitude | MagAuthor | EventLocationName | EventType";
/** The event as the catalogue's list has it: what its QuakeML prefers, rounded. */
const listed = (): string => {
  const origin = xml.match(/<preferredOriginID>([^<]+)/)?.[1];
  const preferred = xml.slice(xml.indexOf(`<origin publicID="${origin}"`));
  const time = preferred.match(/<time><value>([^<.Z]+)/)?.[1];
  const type = xml.match(/<\/preferredMagnitudeID><type>([^<]+)/)?.[1];
  const magnitude = feature.properties.magnitude?.toFixed(1) ?? "";
  const depth = (Number(preferred.match(/<depth><value>([^<]+)/)?.[1]) / 1000).toFixed(1);
  return `${EVENT}|${time}|-38.027|176.992|${depth}|GNS|GNS|GNS|${EVENT}|MLv|${magnitude}|GNS|Whakatane|${type}`;
};
const calls: URL[] = [];
const lookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const collection = (features: unknown[]) => JSON.stringify({ type: "FeatureCollection", features });
const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(input));
  calls.push(u);
  if (outage) return new Response(null, { status: 503 });
  if (u.hostname === "api.geonet.org.nz") {
    expect(new Headers(init?.headers).get("Accept")).toBe("application/vnd.geo+json;version=2");
    if (u.pathname === "/quake")
      return new Response(
        collection(
          recent
            ? [
                malformedDiscovery
                  ? { ...feature, properties: { ...feature.properties, quality: ["best"] } }
                  : feature,
              ]
            : [],
        ),
      );
    if (u.pathname.includes("/history/")) return new Response(collection(historyRows));
    if (noData || noDetail) return new Response(null, { status: 204 });
    return new Response(collection([feature]));
  }
  expect(u.searchParams.has("eventtype")).toBe(false);
  expect(u.searchParams.has("includearrivals")).toBe(false);
  expect(u.searchParams.has("updateafter")).toBe(false);
  if (u.searchParams.has("eventid"))
    return noData || xmlMissing
      ? new Response(null, { status: 204 })
      : new Response(exactXml ?? xml);
  expect(u.searchParams.get("format")).toBe("text");
  if (noData || (u.searchParams.has("updatedafter") && !named))
    return new Response(null, { status: 204 });
  const line = listed();
  const time = Date.parse(`${line.split("|")[1]}Z`);
  const inWindow =
    time >= Date.parse(u.searchParams.get("starttime")!) &&
    time <= Date.parse(u.searchParams.get("endtime")!);
  const lines = [...(inWindow ? [line] : []), ...aftershocks];
  if (lines.length === 0) return new Response(null, { status: 204 });
  return new Response([HEADER, ...lines, ""].join("\n"));
}) as typeof fetch;
let db: TestDatabase;
let now = "2026-11-07T12:00:00Z";
const poll = (importers?: ImporterRunner) =>
  runSource(feed, {
    ...(importers ? { importers } : {}),
    sql: db.sql,
    fetch: fakeFetch,
    lookup,
    now: () => now,
    model: { registry, instanceId: "geonet-test" },
    raw: createRawArchive(db.sql, { dir: rawDir }),
    roles: createRoleState(),
  });
const kept = async () =>
  (
    await db.sql<
      { record: Record<string, unknown>; tombstone_reason: string | null }[]
    >`SELECT record, tombstone_reason FROM conditions.situation WHERE id = ${ID}`
  )[0]!;
const cursor = async () =>
  (
    await db.sql<
      { t: string }[]
    >`SELECT as_of::text AS t FROM conditions.importer_checkpoint WHERE source_id = ${feed.id}`
  )[0]?.t;

beforeAll(async () => {
  db = await createTestDatabase();
  rawDir = mkdtempSync(join(tmpdir(), "geonet-raw-"));
  await syncSources(db.sql, [
    { ...feed, restricted: false },
    {
      ...feed,
      id: "usgs-quakes",
      format: "usgs",
      license: "LicenseRef-US-Gov-Public-Domain",
      restricted: false,
    },
  ]);
}, 180_000);
afterAll(async () => {
  try {
    await db?.close();
  } finally {
    if (rawDir) rmSync(rawDir, { recursive: true, force: true });
  }
}, 30_000);

describe("GeoNet bounded worker and durable publication lifecycle", () => {
  it("publishes the enabled catalogue through ordinary runSource without attestation", async () => {
    expect(feed.disabled).toBeUndefined();
    expect(sourcesOf({ sources: [feed] }).map((s) => s.id)).toContain(feed.id);
    expect(
      (
        await runSource(feed, {
          sql: db.sql,
          fetch: fakeFetch,
          lookup,
          now: () => now,
          model: { registry, instanceId: "geonet-test" },
          roles: createRoleState(),
        })
      ).error,
    ).toBeUndefined();
  });
  it("publishes precise canonical values and exposes credits through API/export", async () => {
    now = "2026-11-07T12:00:01Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).record).toMatchObject({
      id: ID,
      externalIds: [{ scheme: "geonet:event", id: EVENT }],
      details: {
        magnitude: { value: 2.1407037605271118, scale: "MLv" },
        depth: { value: 3969.5246219635, unit: "m" },
        reviewed: true,
      },
      provenance: { sourceFormat: "geonet" },
      freshness: { fetchedAt: "2026-11-07T12:00:00Z" },
    });
    const capturedPayloads =
      await db.sql`SELECT hash, url_key, fetch_id, storage_key FROM conditions.raw_payload WHERE source_id = ${feed.id}`;
    expect(capturedPayloads.length).toBeGreaterThan(0);
    expect(capturedPayloads.some((r) => String(r.url_key).includes("history"))).toBe(true);
    for (const r of capturedPayloads) {
      expect(r.fetch_id).not.toBeNull();
      expect(readFileSync(join(rawDir, r.storage_key)).byteLength).toBeGreaterThan(0);
    }
    const app = Fastify();
    registerScope(app, undefined);
    registerApiRoutes(app, db.sql, {
      registry,
      now: () => new Date(now),
      catalog: { sources: [feed] },
    });
    await app.ready();
    try {
      const q = `?from=2026-11-06T00:00:00Z&to=${now}&domain=hazards`;
      const res = await app.inject(`/situations${q}`);
      expect(res.statusCode).toBe(200);
      expect(res.json().records).toHaveLength(1);
      expect(res.json().records[0]).toMatchObject({
        id: ID,
        details: { magnitude: { value: 2.1407037605271118, scale: "MLv" } },
        provenance: {
          attribution: {
            license: "LicenseRef-CC-BY-3.0-NZ",
            licenseUrl: "https://creativecommons.org/licenses/by/3.0/nz/",
          },
        },
      });
      expect(JSON.stringify(res.json())).toContain("10.21420/0S8P-TZ38");
      const geo = await app.inject(`/situations.geojson${q}`);
      expect(geo.statusCode).toBe(200);
      expect(JSON.stringify(geo.json())).toContain(ID);
      expect(JSON.stringify(geo.json())).toContain("CC-BY-3.0-NZ");
      const sourceResponse = await app.inject("/sources");
      expect(sourceResponse.statusCode).toBe(200);
      expect(JSON.stringify(sourceResponse.json())).toContain("nz-geonet-quakes");
      expect(feed.disabled).toBeUndefined();
      const source = sourcesOf({ sources: [feed] })[0]!;
      expect(source).toMatchObject({ id: "nz-geonet-quakes", license: "LicenseRef-CC-BY-3.0-NZ" });
      expect(source.attribution).toContain("NHC");
      expect(source.attribution).toContain("NEMA");
      expect(source.attribution).toContain("Modified:");
    } finally {
      await app.close();
    }
  });
  it("keeps GeoNet and USGS separate at an identical epicentre and enforces upstream public rights", async () => {
    now = "2026-11-07T12:01:00Z";
    expect((await poll()).error).toBeUndefined();
    const draft = geonetDraft(feed, feature, undefined, now)!;
    draft["id"] = "oc:situation:usgs-quakes:synthetic-same-epicentre";
    draft["externalIds"] = [{ scheme: "usgs:event", id: "synthetic-same-epicentre" }];
    draft["provenance"] = {
      ...(draft["provenance"] as Record<string, unknown>),
      sourceId: "usgs-quakes",
      sourceFormat: "usgs",
      recordId: "synthetic-same-epicentre",
      attribution: { provider: "USGS", license: "LicenseRef-US-Gov-Public-Domain" },
    };
    const summary = await writeSnapshot(
      db.sql,
      "usgs-quakes",
      { situations: [draft] },
      { registry, instanceId: "geonet-test", now, complete: true },
    );
    expect(summary.rejected).toEqual([]);
    const app = Fastify();
    registerScope(app, undefined);
    registerApiRoutes(app, db.sql, { registry, now: () => new Date(now) });
    const q = "/situations?domain=hazards&from=2026-11-06T00:00:00Z&to=2026-11-07T12:00:00Z";
    try {
      const both = await app.inject(q);
      expect(
        both
          .json()
          .records.map((r: Record<string, unknown>) => r["id"])
          .sort(),
      ).toEqual([ID, "oc:situation:usgs-quakes:synthetic-same-epicentre"].sort());
      await db.sql`UPDATE conditions.situation SET record = jsonb_set(record, '{provenance,upstream}', '[{"publisher":"Synthetic restricted upstream","license":"NOASSERTION"}]'::jsonb) WHERE id = ${ID}`;
      const filtered = await app.inject(q);
      expect(filtered.json().records.map((r: Record<string, unknown>) => r["id"])).toEqual([
        "oc:situation:usgs-quakes:synthetic-same-epicentre",
      ]);
      const geo = await app.inject(q.replace("/situations?", "/situations.geojson?"));
      expect(JSON.stringify(geo.json())).not.toContain(ID);
    } finally {
      await db.sql`UPDATE conditions.situation SET record = record #- '{provenance,upstream}' WHERE id = ${ID}`;
      await db.sql`DELETE FROM conditions.situation WHERE source_id = 'usgs-quakes'`;
      await app.close();
    }
  });
  it("keeps stable identity through MMI 3 to 2 and a revision crossing a window boundary, then retains it across cap rollover and 204", async () => {
    now = "2026-11-07T12:02:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).record).toMatchObject({ id: ID, extras: { geonetLocalityMmi: 3 } });
    const previous = await cursor();
    expect(Date.parse(previous!)).toBe(Date.parse(now));
    const start = calls.length;
    feature.properties.mmi = 2;
    feature.properties.depth = 10;
    feature.properties.time = "2026-11-05T11:59:59Z";
    // 204 enrichment has no invented typed scale; API depth is kilometres.
    xml = capturedXml
      .replace("2026-11-06T20:03:41.541356Z", "2026-11-05T11:59:59Z")
      .replace("3969.5246219635", "10000");
    stampRevision("2026-11-07T12:09:00Z");
    now = "2026-11-07T12:10:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).record).toMatchObject({
      id: ID,
      extras: { geonetLocalityMmi: 2 },
      details: { depth: { value: 10000, unit: "m" } },
      validity: { start: "2026-11-05T11:59:59Z" },
    });
    expect(calls.slice(start).flatMap((u) => u.searchParams.getAll("updatedafter"))).toEqual([
      new Date(Date.parse(previous!) - 60_000).toISOString(),
    ]);

    // Each poll creates a fresh role state against the same durable publication.
    recent = false;
    noData = true;
    now = "2026-11-07T12:20:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).tombstone_reason).toBeNull();
    expect((await kept()).record).toHaveProperty("freshness.fetchedAt", "2026-11-07T12:10:00Z");
  });
  it("moves neither its coverage nor the publication in an outage", async () => {
    noData = false;
    now = "2026-11-07T12:30:00Z";
    expect((await poll()).error).toBeUndefined();
    const before = await cursor();
    const record = (await kept()).record;
    outage = true;
    now = "2026-11-07T12:40:00Z";
    expect((await poll()).error).toContain("503");
    expect(await cursor()).toBe(before);
    expect((await kept()).record).toEqual(record);
    outage = false;
    expect((await poll()).error).toBeUndefined();
    expect(await cursor()).not.toBe(before);
  });
  it("withdraws an explicitly reclassified event even when the API detail is absent", async () => {
    xml = xml.replace("<type>earthquake</type>", "<type>quarry blast</type>");
    noDetail = true;
    stampRevision("2026-11-07T12:44:00Z");
    now = "2026-11-07T12:45:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).tombstone_reason).toBe("withdrawn");
    xml = xml.replace("<type>quarry blast</type>", "<type>earthquake</type>");
    noDetail = false;
    recent = true;
    malformedDiscovery = false;
    stampRevision("2026-11-07T12:45:30Z");
    now = "2026-11-07T12:46:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).tombstone_reason).toBeNull();
  });
  it("explicit deleted immediately withdraws; recovery and expiry are separate dispositions", async () => {
    feature.properties.quality = "deleted";
    stampRevision("2026-11-07T12:49:00Z");
    now = "2026-11-07T12:50:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).tombstone_reason).toBe("withdrawn");
    feature.properties.quality = "best";
    recent = true;
    malformedDiscovery = false;
    stampRevision("2026-11-07T12:59:00Z");
    now = "2026-11-07T13:00:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).tombstone_reason).toBeNull();
    noData = true;
    recent = false;
    now = "2026-11-10T00:00:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).tombstone_reason).toBe("expired");
    const app = Fastify();
    registerScope(app, undefined);
    registerApiRoutes(app, db.sql, { registry, now: () => new Date(now) });
    try {
      const response = await app.inject(
        "/situations?domain=hazards&from=2026-11-04T00:00:00Z&to=2026-11-10T00:00:00Z",
      );
      expect(response.statusCode).toBe(200);
      expect(response.json().records).toEqual([]);
    } finally {
      await app.close();
    }
  });
  it("ends with its source, in the middle of its requests, and leaves the coverage as it was", async () => {
    const before = await cursor();
    noData = false;
    recent = true;
    now = "2026-11-10T00:10:00Z";
    const withdrawn = new AbortController();
    const asked = calls.length;
    const result = await runSource(feed, {
      sql: db.sql,
      fetch: (async (input, init) => {
        if (String(input).includes("fdsnws")) withdrawn.abort(new Error("withdrawn"));
        return fakeFetch(input, init);
      }) as typeof fetch,
      lookup,
      now: () => now,
      model: { registry, instanceId: "geonet-test" },
      retired: withdrawn.signal,
      roles: createRoleState(),
    });
    expect(result).toMatchObject({ superseded: true });
    expect(calls.length - asked).toBeLessThanOrEqual(2);
    expect(await cursor()).toBe(before);
    // The request that was cut off may still be under way: the next poll would wait for it.
    const cut = await db.sql`
      DELETE FROM conditions.dispatch_reservation WHERE source_id = ${feed.id} RETURNING 1`;
    expect(cut).toHaveLength(1);
  });
});

describe("GeoNet conflicting and malformed revisions retain publication", () => {
  const cases = [
    "stale best history",
    "stale deleted history",
    "bad JSON depth",
    "bad JSON mmi",
    "bad JSON clock",
    "bad deleted",
    "bad XML depth",
    "bad XML magnitude",
    "bad XML clock",
    "bad XML reference",
    "bad XML namespace",
    "API XML revision conflict",
    "missing XML event clock",
    "duplicate magnitude forward",
    "duplicate magnitude reverse",
    "bad reclassified XML",
  ];
  it.each(["bad discovery quality", ...cases])("keeps its record for %s", async (scenario) => {
    for (const k of Object.keys(feature)) delete feature[k];
    Object.assign(feature, structuredClone(captured));
    xml = capturedXml;
    exactXml = undefined;
    historyRows = [];
    recent = true;
    malformedDiscovery = false;
    noData = false;
    noDetail = false;
    outage = false;
    // The preceding expiry test used Nov 10; use an independent source publication baseline.
    await db.sql`DELETE FROM conditions.importer_checkpoint WHERE source_id = ${feed.id}`;
    now = "2026-11-08T12:00:00Z";
    expect((await poll()).error).toBeUndefined();
    const before = await kept();
    const beforeCursor = await cursor();
    const [baseline] = await db.sql<{ id: string }[]>`
      SELECT max(id) AS id FROM conditions.source_poll_attempt WHERE source = ${feed.id}`;
    if (scenario.startsWith("stale")) {
      delete feature.properties.modificationTime;
      const h = structuredClone(captured);
      if (scenario === "stale best history") feature.properties.quality = "deleted";
      else h.properties.quality = "deleted";
      historyRows = [h];
    }
    if (scenario === "bad discovery quality") malformedDiscovery = true;
    // Else it would be all that the recent list holds.
    if (scenario.startsWith("bad JSON") || scenario === "bad deleted") recent = false;
    if (scenario === "bad JSON depth") feature.properties.depth = "broken";
    if (scenario === "bad JSON mmi") feature.properties.mmi = "broken";
    if (scenario === "bad JSON clock") feature.properties.modificationTime = "broken";
    if (scenario === "bad deleted") {
      feature.properties.quality = "deleted";
      feature.properties.depth = "broken";
    }
    if (scenario === "bad XML depth") xml = xml.replace("3969.5246219635", "broken");
    if (scenario === "bad XML magnitude") xml = xml.replace("2.1407037605271118", "broken");
    if (scenario === "bad XML clock") xml = xml.replaceAll("2026-11-06T20:06:22.536381Z", "broken");
    if (scenario === "bad XML reference")
      xml = xml.replace("<preferredMagnitudeID>", "<preferredMagnitudeID>missing-");
    if (scenario === "bad XML namespace")
      xml = xml.replace("http://quakeml.org/xmlns/bed/1.2", "urn:wrong");
    if (scenario === "API XML revision conflict") feature.properties.time = "2026-11-06T20:04:00Z";
    if (scenario === "missing XML event clock")
      xml = xml
        .replace("<creationTime>2026-11-06T20:04:11.296939Z</creationTime>", "")
        .replace(/<scs:modificationTime[^>]*>[^<]*<\/scs:modificationTime>/g, "");
    if (scenario.startsWith("duplicate magnitude")) {
      const a = xml.match(/<event publicID=[\s\S]*?<\/event>/)![0];
      const b = a.replace(
        "<preferredMagnitudeID>smi:nz.org.geonet/Magnitude/20261106200610.51543.24633",
        "<preferredMagnitudeID>smi:nz.org.geonet/Magnitude/20261106200610.516524.24642",
      );
      xml = xml.replace(a, scenario.endsWith("forward") ? a + b : b + a);
    }
    if (scenario === "bad reclassified XML")
      xml = xml
        .replace("<type>earthquake</type>", "<type>quarry blast</type>")
        .replace("3969.5246219635", "broken");
    now = "2026-11-08T12:01:00Z";
    // A list nobody can read fails the poll. An event alone waits for the next one.
    const alone = scenario !== "bad discovery quality";
    const { error, skipped } = await poll();
    if (alone) expect({ error, skipped }).toEqual({ skipped: { malformed: 1 } });
    else expect(error).toBeDefined();
    expect(await kept()).toEqual(before);
    if (!alone) expect(await cursor()).toBe(beforeCursor);
    const attempts = await db.sql`SELECT outcome FROM conditions.source_poll_attempt
      WHERE source = ${feed.id} AND id > ${baseline!.id}`;
    expect(attempts.map((row) => row.outcome === "failed")).toEqual([!alone]);
  });
  it("accepts the event's own solution where the list has it as something else", async () => {
    // Independent intra-acquisition ordering scenario, not the preceding durable generation.
    await db.sql`DELETE FROM conditions.importer_checkpoint WHERE source_id = ${feed.id}`;
    malformedDiscovery = false;
    Object.assign(feature, structuredClone(captured));
    historyRows = [];
    noData = false;
    xml = capturedXml.replace("<type>earthquake</type>", "<type>quarry blast</type>");
    exactXml = capturedXml.replaceAll("2026-11-06T20:06:22.536381Z", "2026-11-08T12:01:30Z");
    feature.properties.modificationTime = "2026-11-08T12:01:30Z";
    now = "2026-11-08T12:02:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).tombstone_reason).toBeNull();
    expect((await kept()).record).toMatchObject({
      type: "earthquake",
      details: { magnitude: { value: 2.1407037605271118, scale: "MLv" } },
    });
  });
  it("checks a tied history against the exact event on every poll before committing", async () => {
    await db.sql`DELETE FROM conditions.importer_checkpoint WHERE source_id = ${feed.id}`;
    Object.assign(feature, structuredClone(captured));
    delete feature.properties.modificationTime;
    xml = capturedXml;
    exactXml = undefined;
    const alternate = structuredClone(captured);
    Object.assign(alternate.properties, { magnitude: 2.7, mmi: 4 });
    historyRows = [alternate, captured];
    now = "2026-11-08T12:02:10Z";
    expect((await poll()).error).toBeUndefined();
    const before = await kept();
    expect(before.record).toMatchObject({
      details: { magnitude: { value: 2.1407037605271118, scale: "MLv" } },
      extras: { geonetLocalityMmi: 3 },
    });
    historyRows.reverse();
    now = "2026-11-08T12:02:20Z";
    expect((await poll()).error).toBeUndefined();
    const covered = await cursor();
    xmlMissing = true;
    now = "2026-11-08T12:02:30Z";
    expect(await poll()).toMatchObject({ skipped: { malformed: 1 } });
    expect(await cursor()).not.toEqual(covered);
    expect(await kept()).toEqual(before);
    xmlMissing = false;
  });
  it("accepts contractual absent measurements with XML 204", async () => {
    // Independent cold-start missing-measurement scenario.
    await db.sql`DELETE FROM conditions.importer_checkpoint WHERE source_id = ${feed.id}`;
    Object.assign(feature, structuredClone(captured));
    historyRows = [];
    xmlMissing = true;
    feature.properties.depth = null;
    feature.properties.magnitude = null;
    feature.properties.mmi = null;
    now = "2026-11-08T12:03:00Z";
    expect((await poll()).error).toBeUndefined();
    expect((await kept()).record).not.toHaveProperty("details.depth");
    expect((await kept()).record).not.toHaveProperty("details.magnitude");
    expect((await kept()).record).not.toHaveProperty("extras.geonetLocalityMmi");
    expect(await cursor()).toContain("12:03:00");
    xmlMissing = false;
  });
});

it.each(["older deleted", "equal-clock deleted", "equal-clock XML reclassification"])(
  "rejects %s after a newer durable publication",
  async (scenario) => {
    await db.sql`DELETE FROM conditions.importer_checkpoint WHERE source_id = ${feed.id}`;
    Object.assign(feature, structuredClone(captured));
    feature.properties.modificationTime = "2026-11-08T12:03:30Z";
    xml = capturedXml.replaceAll("2026-11-06T20:06:22.536381Z", "2026-11-08T12:03:30Z");
    exactXml = undefined;
    historyRows = [];
    recent = true;
    noData = false;
    noDetail = false;
    now = "2026-11-08T12:04:00Z";
    expect((await poll()).error).toBeUndefined();
    const before = await kept(),
      covered = await cursor();
    Object.assign(feature, structuredClone(captured));
    feature.properties.quality = "deleted";
    xml = capturedXml;
    if (scenario === "equal-clock deleted")
      feature.properties.modificationTime = "2026-11-08T12:03:30Z";
    if (scenario === "equal-clock XML reclassification") {
      feature.properties.quality = "best";
      stampRevision("2026-11-08T12:03:30Z");
      xml = xml.replace("<type>earthquake</type>", "<type>quarry blast</type>");
    }
    now = "2026-11-08T12:05:00Z";
    const { error, skipped } = await poll();
    expect({ error, skipped }).toEqual({ skipped: { malformed: 1 } });
    expect(await kept()).toEqual(before);
    expect(await cursor()).not.toBe(covered);
  },
);

it("admits one of two polls that start together, and commits its one generation", async () => {
  Object.assign(feature, structuredClone(captured));
  xml = capturedXml;
  stampRevision("2026-11-08T12:05:30Z");
  exactXml = undefined;
  historyRows = [];
  now = "2026-11-08T12:06:00Z";
  const results = await Promise.all([poll(), poll()]);
  expect(results.filter((r) => r.refused?.reason === "busy")).toHaveLength(1);
  expect(results.filter((r) => !r.refused && !r.error)).toHaveLength(1);
  expect((await kept()).tombstone_reason).toBeNull();
  expect(await cursor()).toContain("12:06:00");
});

it("moves neither the quake nor its coverage once its approval ended, whether it read or failed", async () => {
  const state = async () => [
    await kept(),
    await cursor(),
    ...(await db.sql`SELECT * FROM conditions.source_status WHERE source = ${feed.id}`),
  ];
  const before = await state();
  for (const [failing, clock] of [
    [false, "2026-11-08T12:06:20Z"],
    [true, "2026-11-08T12:06:40Z"],
  ] as const) {
    now = clock;
    stampRevision(clock);
    const restore = await withdrawAtWrite(
      db.sql,
      feed.id,
      failing ? "source_status" : "importer_checkpoint",
    );
    outage = failing;
    try {
      expect(await poll()).toMatchObject({ superseded: true });
    } finally {
      outage = false;
      await restore();
    }
    expect(await state()).toEqual(before);
  }
});

it("decodes the very bytes it was sent, once each, with the reader that planned them", async () => {
  await db.sql`DELETE FROM conditions.importer_checkpoint WHERE source_id = ${feed.id}`;
  Object.assign(feature, structuredClone(captured));
  xml = capturedXml;
  exactXml = undefined;
  historyRows = [];
  noData = false;
  noDetail = false;
  malformedDiscovery = false;
  now = "2026-11-08T12:07:00Z";
  const child = testImporters();
  const run = vi.spyOn(child, "run");
  const asked = calls.length;
  try {
    expect((await poll(child)).error).toBeUndefined();
    const operations = run.mock.calls.map(([, { invoke }]) => invoke.operation);
    expect(operations.filter((operation) => operation === "decode")).toEqual(["decode"]);
    expect(operations.at(-1)).toBe("decode");
    const [artifact, { bodies, invoke }] = run.mock.lastCall!;
    expect(new Set(run.mock.calls.map(([used]) => used.digest))).toEqual(
      new Set([artifact.digest]),
    );
    expect(invoke).toMatchObject({ receipts: { length: calls.length - asked } });
    expect(bodies.some((body) => String(body) === capturedXml)).toBe(true);
    expect((await kept()).record).toHaveProperty("details.magnitude.scale", "MLv");
  } finally {
    await child.close();
  }
});

it("publishes what a poll changes and withdraws, and is caught when it does not", async () => {
  const guard = await guardPublications(db.sql);
  const step = async (clock: string, over: () => void) => {
    over();
    stampRevision(clock);
    now = new Date(Date.parse(clock) + 30_000).toISOString();
    expect((await poll()).error).toBeUndefined();
  };
  const seen = (changes: Awaited<ReturnType<typeof guard.watch>>) =>
    changes.filter((c) => c.shows !== "nothing").map((c) => [c.table, c.problem]);
  const changed = await guard.watch(() =>
    step("2026-11-08T12:09:00Z", () => {
      feature.properties.mmi = 4;
    }),
  );
  expect(seen(changed)).toEqual([["situation", null]]);
  const withdrawn = await guard.watch(() =>
    step("2026-11-08T12:11:00Z", () => {
      xml = xml.replace("<type>earthquake</type>", "<type>quarry blast</type>");
      noDetail = true;
    }),
  );
  expect((await kept()).tombstone_reason).toBe("withdrawn");
  expect(seen(withdrawn)).toEqual([["situation", null]]);
  const caught = await guard.without("stamps", () =>
    step("2026-11-08T12:13:00Z", () => {
      xml = xml.replace("<type>quarry blast</type>", "<type>earthquake</type>");
      noDetail = false;
    }),
  );
  expect(seen(caught)).toEqual([["situation", "the change is not stamped"]]);
});

describe("an earthquake GeoNet says nothing new of", () => {
  const at = (minute: number) => `2026-11-08T13:${String(minute).padStart(2, "0")}:00Z`;
  /** The requests of one poll at `minute`. */
  const ask = async (minute: number) => {
    now = at(minute);
    const before = calls.length;
    expect((await poll()).error).toBeUndefined();
    return calls.slice(before).map((u) => u.pathname + (u.searchParams.has("eventid") ? "#" : ""));
  };
  const LISTS = ["/quake", ...Array(2).fill("/fdsnws/event/1/query")];
  const EVENT_ITSELF = [`/quake/${EVENT}`, `/quake/history/${EVENT}`, "/fdsnws/event/1/query#"];
  const endpoints = () => db.sql<{ until: Date; ended: string[] }[]>`
    SELECT records_until AS until, ended FROM conditions.source_endpoint
     WHERE source_id = ${feed.id}`;

  it("is not asked for, and stays as it is while its endpoints are confirmed", async () => {
    await db.sql`DELETE FROM conditions.importer_checkpoint WHERE source_id = ${feed.id}`;
    Object.assign(feature, structuredClone(captured));
    xml = capturedXml;
    noDetail = false;
    named = false;
    expect(await ask(0)).toEqual([...LISTS.slice(0, 2), ...EVENT_ITSELF]);
    const before = await kept();
    await db.sql`UPDATE conditions.source_endpoint SET records_until = ${at(5)}
                  WHERE source_id = ${feed.id}`;
    expect(await ask(10)).toEqual(LISTS);
    expect(await kept()).toEqual(before);
    for (const { until } of await endpoints())
      expect(until.getTime()).toBeGreaterThan(Date.parse(at(59)));
  });

  it("is corrected by the next poll where the catalogue alone shows it", async () => {
    recent = false;
    feature.properties.depth = 5;
    xml = xml.replace("3969.5246219635", "5000");
    stampRevision("2026-11-08T13:15:00Z");
    expect(await ask(20)).toEqual([...LISTS, ...EVENT_ITSELF]);
    expect((await kept()).record).toHaveProperty("details.depth.value", 5000);
    recent = true;
    expect(await ask(30)).toEqual(LISTS);
  });

  it("comes back after an outage ended it, without being asked for", async () => {
    await db.sql`UPDATE conditions.source_endpoint SET records_until = ${at(31)}
                  WHERE source_id = ${feed.id}`;
    const swept = { registry, instanceId: "geonet-test", now: at(35), historyDays: 90 };
    expect((await sweepRecords(db.sql, swept)).orphaned).toBe(1);
    expect((await kept()).tombstone_reason).toBe("expired");
    expect(await ask(40)).toEqual(LISTS);
    expect((await kept()).tombstone_reason).toBeNull();
    for (const { ended } of await endpoints()) expect(ended).toEqual([]);
  });

  it("stays erased, costs GeoNet nothing, and returns once the erasure is lifted", async () => {
    const context = { registry, instanceId: "geonet-test", now: at(41) };
    await eraseRecord(db.sql, { class: "situation", id: ID }, context);
    const shown = () => db.sql`SELECT 1 FROM conditions.situation
                                WHERE id = ${ID} AND tombstoned_at IS NULL`;
    expect(await ask(50)).toEqual(LISTS);
    expect(await shown()).toHaveLength(0);
    expect(await liftRecord(db.sql, ID)).toBe(true);
    expect(await ask(59)).toEqual(LISTS);
    expect(await shown()).toHaveLength(1);
  });

  it("leaves the weakest out where there are too many, stays fresh and says so", async () => {
    aftershocks = Array.from(
      { length: 600 },
      (_, n) =>
        `2026p${100_000 + n}|2026-11-08T12:59:00|-38.0|177.0|4.0|GNS|GNS|GNS|2026p${100_000 + n}|MLv|1.0|GNS|Whakatane|earthquake`,
    );
    // An earlier case polled two days ahead of this one.
    await db.sql`DELETE FROM conditions.source_status WHERE source = ${feed.id}`;
    now = "2026-11-08T14:10:00Z";
    const asked = calls.length;
    const result = await poll();
    expect(result.error).toBeUndefined();
    expect(calls).toHaveLength(asked + LISTS.length);
    const [status] = await db.sql`
      SELECT last_outcome, last_error, consecutive_failures, last_success_at,
             freshness_deadline > last_attempt_at AS fresh
        FROM conditions.source_status WHERE source = ${feed.id}`;
    expect(status).toEqual({
      last_outcome: "changed",
      last_error:
        "600 of 601 earthquakes of the last 72 hours are left out, all below magnitude 1.1, " +
        "for there are too many to follow",
      consecutive_failures: 0,
      last_success_at: new Date(now),
      fresh: true,
    });
    const [checkpoint] = await db.sql`SELECT coverage FROM conditions.importer_checkpoint
                                       WHERE source_id = ${feed.id}`;
    expect(checkpoint!.coverage).toMatchObject({ above: 1.1, until: now });
    expect((await kept()).tombstone_reason).toBeNull();
    aftershocks = [];
    now = "2026-11-08T14:20:00Z";
    expect((await poll()).error).toBeUndefined();
    const [after] = await db.sql`SELECT last_error FROM conditions.source_status
                                  WHERE source = ${feed.id}`;
    expect(after!.last_error).toBeNull();
  });
});
