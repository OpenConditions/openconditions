import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import type { LookupFn } from "@openconditions/ingest-framework";
import type { OsmWay, SpineSubgraph } from "@openconditions/roads";
import { sweepRecords } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { FeedStatusStore } from "../feed-status.js";
import { drainBindingQueue } from "../pipeline/bind-records.js";
import { activateRoadGraph } from "../pipeline/graph-state.js";
import { importOsmRoads } from "../pipeline/osm-import.js";
import { createParseProcess, type ParseProcess } from "../pipeline/parse-process.js";
import { runSource } from "../pipeline/run.js";
import { buildSegments } from "../pipeline/segment-build.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG, repoFeed, testFeed } from "./helpers/catalog.js";
import { registry, writeSituations } from "./helpers/situations.js";

/**
 * The NDW slice end to end against a real disposable PostGIS: fetch the
 * reviewed gzip capture through the shipped descriptor, accept it, import the
 * frozen A76 spine, bind, then publish through the real HTTP routes.
 *
 * The source fixture is NDW data under CC0-1.0; the spine is OpenStreetMap data
 * under ODbL (see its own manifest). Source timestamps are the capture's own;
 * where a case needs a clock relative to the database's `now()` it shifts
 * source status explicitly and says so.
 */

const SOURCE = "nl-ndw-events";
const CHECKED_AT = "2026-09-12T07:14:00.000Z";
const MODEL = { registry, instanceId: "test.local" };
const situationId = (local: string) => `oc:situation:${SOURCE}:${local}`;
/**
 * The DATEX records of one situation fold into it: the roadworks situation
 * carries the height, emergency-services and displacement records.
 */
const ROADWORKS_ID = situationId("RWS01_SM1080891_D2_WWA");
const LORRY_POSITIVE_ID = situationId("NLRWS_0005382945");
const LORRY_NEGATIVE_ID = situationId("NLRWS_0005406494");
const OBSTRUCTION_ID = situationId("NDW08_2e188db4-9bff-492d-bf28-90e17bffac8c_SIT");
/** The conditional effects, as `<situationId>#<effectId>` condition ids. */
const HEIGHT = `${ROADWORKS_ID}#RWS01_M1080891_NARROW_LANES_D2_WWA/closure`;
const EMERGENCY = `${ROADWORKS_ID}#RWS01_M1080891_EMERGENCY_SERVICES_D2_WWA/access`;
const LORRY_POSITIVE = `${LORRY_POSITIVE_ID}#NLRWS_0005382945_1/closure`;
const LORRY_NEGATIVE = `${LORRY_NEGATIVE_ID}#NLRWS_0005406494_1/closure`;
const CONDITIONAL = [HEIGHT, EMERGENCY, LORRY_POSITIVE, LORRY_NEGATIVE];

const REGION = {
  id: "ndw-a76-test",
  bbox: [5.99, 50.8, 6.04, 50.85] as [number, number, number, number],
  tz: "Europe/Amsterdam",
};
const ENV = { SEGMENT_REGIONS: JSON.stringify([REGION]), BIND_ENABLED: "true" };
/** Wide enough to read every record of the national capture. */
const NL_BBOX = "3,50,8,54";

const xml = readFileSync(
  new URL(
    "../../../../packages/roads/src/__tests__/fixtures/ndw/restrictions-v3.xml",
    import.meta.url,
  ),
  "utf8",
);

const spine = JSON.parse(
  readFileSync(
    new URL(
      "../../../../packages/roads/src/bind/__tests__/fixtures/ndw-a76/spine.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as SpineSubgraph;

const ndwFeed = repoFeed(SOURCE);

const fakeLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

const CONTROL_SOURCE = "control-datex";

/** An unconditional closure on a way this graph imported. Entirely synthetic. */
function controlXml(): string {
  // A long referenced way, so the control binds exactly on this graph.
  const way = spine.segments.find((s) => s.dir === "f" && String(s.wayId) === "721090702")!;
  const posList = (way.coords as [number, number][]).map(([lon, lat]) => `${lat} ${lon}`).join(" ");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><mc:messageContainer xmlns:sit="http://datex2.eu/schema/3/situation" xmlns:mc="http://datex2.eu/schema/3/messageContainer" xmlns:loc="http://datex2.eu/schema/3/locationReferencing" xmlns:com="http://datex2.eu/schema/3/common" modelBaseVersion="3"><mc:payload xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="sit:SituationPublication" lang="nl" modelBaseVersion="3"><com:publicationTime>2026-09-12T07:13:00Z</com:publicationTime><sit:situation id="CONTROL_SITUATION"><sit:situationVersionTime>2026-09-12T07:00:00Z</sit:situationVersionTime><sit:situationRecord xsi:type="sit:RoadOrCarriagewayOrLaneManagement" id="CONTROL_CLOSURE_1" version="1"><sit:situationRecordCreationTime>2025-01-01T00:00:00Z</sit:situationRecordCreationTime><sit:situationRecordVersionTime>2026-09-12T07:00:00Z</sit:situationRecordVersionTime><sit:validity><com:validityStatus>active</com:validityStatus><com:validityTimeSpecification><com:overallStartTime>2025-01-01T00:00:00Z</com:overallStartTime></com:validityTimeSpecification></sit:validity><sit:generalPublicComment><sit:comment><com:values><com:value lang="en">Control closure</com:value></com:values></sit:comment></sit:generalPublicComment><sit:locationReference xsi:type="loc:LinearLocation"><loc:roadNumber>N300</loc:roadNumber><loc:gmlLineString srsName="WGS 84"><loc:posList>${posList}</loc:posList></loc:gmlLineString></sit:locationReference><sit:operatorActionStatus>implemented</sit:operatorActionStatus><sit:complianceOption>mandatory</sit:complianceOption><sit:roadOrCarriagewayOrLaneManagementType>roadClosed</sit:roadOrCarriagewayOrLaneManagementType></sit:situationRecord></sit:situation></mc:payload></mc:messageContainer>`;
}

const controlFeed = testFeed({
  id: CONTROL_SOURCE,
  operator: "control",
  name: "Synthetic unconditional control",
  format: "datex2",
  endpoints: {
    main: { url: "https://control.invalid/situations.xml.gz", gzip: true, cadenceSec: 60 },
  },
  snapshot: {
    completeness: "complete",
    rootElement: "messageContainer",
    publicationElement: "payload",
    publicationType: "SituationPublication",
    recordElement: "situationRecord",
  },
  freshnessWindowSec: 300,
  license: "CC0-1.0",
  licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
  attribution: "Synthetic control",
  country: "NL",
  terms: {
    url: "https://www.ndw.nu/service/copyright",
    note: "publisher",
    reviewedAt: "2026-09-12",
  },
});

/**
 * Convert the frozen directed spine into the `OsmWay` rows the importer
 * consumes: one forward segment per way. `oneway` is inferred false only where
 * the capture also holds the paired backward segment.
 */
function spineToWays(subgraph: SpineSubgraph): OsmWay[] {
  const backward = new Set(
    subgraph.segments.filter((s) => s.dir === "b").map((s) => String(s.wayId)),
  );
  const ways: OsmWay[] = [];
  for (const segment of subgraph.segments) {
    if (segment.dir !== "f") continue;
    ways.push({
      wayId: segment.wayId,
      coords: segment.coords as [number, number][],
      highway: segment.highway,
      oneway: !backward.has(String(segment.wayId)),
      ...(segment.ref ? { ref: segment.ref } : {}),
    });
  }
  return ways;
}

/** Serve one gzip XML body, as the real endpoint does. */
function serveXml(body: string, init: { status?: number; etag?: string } = {}): typeof fetch {
  const status = init.status ?? 200;
  return (async () =>
    new Response(status === 200 ? new Uint8Array(gzipSync(Buffer.from(body, "utf8"))) : null, {
      status,
      headers: {
        "content-type": "application/xml",
        ...(init.etag ? { etag: init.etag } : {}),
      },
    })) as unknown as typeof fetch;
}

let db: TestDatabase;
let sql: postgres.Sql;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  // The ingest run binds the situations it changed itself, and that binder reads the
  // process environment, so the region must be configured the way the service
  // configures it rather than only passed to the explicit calls below.
  for (const key of ["SEGMENT_REGIONS", "BIND_ENABLED"]) {
    savedEnv[key] = process.env[key];
    process.env[key] = ENV[key as keyof typeof ENV];
  }
  db = await createTestDatabase();
  sql = db.sql;
  await importOsmRoads(sql, {
    source: { fetchRegion: async () => spineToWays(spine) },
    now: () => CHECKED_AT,
    regions: [REGION],
  });
  await buildSegments(sql, () => CHECKED_AT, { region: REGION.id });
  await activateRoadGraph(sql, { now: () => CHECKED_AT, env: ENV, generation: "ndw-a76-test" });
}, 240_000);

afterAll(async () => {
  await db?.close();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.record_binding, conditions.record_segment,
    conditions.binding_queue CASCADE`;
  await sql`DELETE FROM conditions.source_status WHERE source = ${SOURCE}`;
});

/** Live situations of the feed: a withdrawn or expired one is tombstoned, not deleted. */
async function ids(): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM conditions.situation
     WHERE source_id = ${SOURCE} AND tombstoned_at IS NULL ORDER BY id`;
  return rows.map((r) => r.id);
}

async function stored(id: string) {
  const [row] = await sql<
    {
      content_hash: string;
      revision: number;
      tombstone_reason: string | null;
      record: Record<string, unknown>;
    }[]
  >`SELECT content_hash, revision, tombstone_reason, record FROM conditions.situation
     WHERE id = ${id}`;
  return row;
}

/** A stored effect's model value, by its condition id. */
async function effect(conditionId: string): Promise<Record<string, unknown> | undefined> {
  const [situation, effectId] = conditionId.split("#") as [string, string];
  const [row] = await sql<{ value: Record<string, unknown> }[]>`
    SELECT value FROM conditions.situation_effect
     WHERE situation_id = ${situation} AND effect_id = ${effectId}`;
  return row?.value;
}

/**
 * The roadworks' bindings at `revision`: its own location's, and one for each
 * conditional effect, which states the Alert-C direction its location does
 * not and so binds on its own at the same place.
 */
const roadworksBindings = (revision: number) =>
  ["", effectIdOf(EMERGENCY), effectIdOf(HEIGHT)].map((effect_id) => ({
    effect_id,
    status: "ambiguous",
    record_revision: revision,
  }));

function effectIdOf(conditionId: string): string {
  return conditionId.split("#")[1]!;
}

async function ownBinding(id: string) {
  return sql<{ effect_id: string; status: string; record_revision: number }[]>`
    SELECT effect_id, status, record_revision FROM conditions.record_binding
     WHERE record_class = 'situation' AND record_id = ${id} ORDER BY effect_id`;
}

function sweep() {
  return sweepRecords(sql, {
    ...MODEL,
    now: new Date().toISOString(),
    maxAgeSec: 3600,
    historyDays: 7,
  });
}

async function ingest(
  body = xml,
  init: { status?: number; etag?: string; now?: string; parseProcess?: ParseProcess } = {},
): Promise<Awaited<ReturnType<typeof runSource>>> {
  return runSource(ndwFeed, {
    sql,
    fetch: serveXml(body, init),
    lookup: fakeLookup,
    now: () => init.now ?? CHECKED_AT,
    model: MODEL,
    ...(init.parseProcess ? { parseProcess: init.parseProcess } : {}),
  });
}

async function seed(): Promise<void> {
  const result = await ingest(xml, { etag: 'W/"v1"' });
  expect(result.error).toBeUndefined();
}

async function app() {
  const instance = Fastify();
  registerPublishRoutes(instance, sql, new FeedStatusStore(), REPO_CATALOG);
  registerApiRoutes(instance, sql, { registry });
  await instance.ready();
  return instance;
}

describe("ndw record lifecycle against a real database", () => {
  it("accepts the capture and keeps the source's own freshness window", async () => {
    const result = await ingest();
    expect(result.error).toBeUndefined();
    expect(await ids()).toEqual(
      [ROADWORKS_ID, LORRY_POSITIVE_ID, LORRY_NEGATIVE_ID, OBSTRUCTION_ID].sort(),
    );
    const status = await sql<{ freshness_window_sec: number | null }[]>`
      SELECT freshness_window_sec FROM conditions.source_status WHERE source = ${SOURCE}`;
    // NDW's own 300 seconds, never Finland's inherited 600.
    expect(status[0]!.freshness_window_sec).toBe(300);
  }, 180_000);

  it("publishes the capture parsed in the child process as it does parsed inline", async () => {
    const inline = await ingest(xml, { etag: 'W/"inline"' });
    expect(inline.error).toBeUndefined();
    const before = await stored(ROADWORKS_ID);
    const child = createParseProcess({ minBytes: 0 });
    try {
      const apart = await ingest(xml, { etag: 'W/"apart"', parseProcess: child });
      expect(apart.error).toBeUndefined();
      // The same drafts: every situation stands as it was, none written again.
      expect(apart).toMatchObject({ count: 0, inserted: 0, updated: 0, deleted: 0 });
      expect(apart.snapshot).toEqual(inline.snapshot);
      expect(apart.skipped).toEqual(inline.skipped);
      expect(apart.rejected).toBe(inline.rejected);
      expect(await stored(ROADWORKS_ID)).toEqual(before);
    } finally {
      await child.close();
    }
  }, 180_000);

  it("walks update, unchanged, 304, failure, staleness and orphan cleanup", async () => {
    await seed();
    const first = await stored(ROADWORKS_ID);
    expect(first!.revision).toBe(1);
    expect(await ownBinding(ROADWORKS_ID)).toEqual(roadworksBindings(1));

    // Synthetic: the publisher raises the conditioned height to 4.7 m.
    const raised = xml
      .replace(
        "<com:vehicleHeight>4.5</com:vehicleHeight>",
        "<com:vehicleHeight>4.7</com:vehicleHeight>",
      )
      .replace(
        'id="RWS01_M1080891_NARROW_LANES_D2_WWA" version="133"',
        'id="RWS01_M1080891_NARROW_LANES_D2_WWA" version="134"',
      );
    const updated = await ingest(raised, { etag: 'W/"v2"', now: "2026-09-12T07:16:00.000Z" });
    expect(updated.error).toBeUndefined();
    const second = await stored(ROADWORKS_ID);
    expect(second!.content_hash).not.toBe(first!.content_hash);
    expect(second!.revision).toBe(2);
    expect((await effect(HEIGHT))?.["applicability"]).toMatchObject({
      include: [{ when: [{ value: { value: 4.7, unit: "m" } }] }],
    });
    // No binding may stay current against the superseded content: the stored
    // binding tracks the new revision, so nothing routes on the 4.5 m version.
    expect(await ownBinding(ROADWORKS_ID)).toEqual(roadworksBindings(2));

    // An accepted unchanged 200 leaves content and the queue alone.
    await sql`DELETE FROM conditions.binding_queue`;
    const unchanged = await ingest(raised, { now: "2026-09-12T07:18:00.000Z" });
    expect(unchanged.error).toBeUndefined();
    expect(await stored(ROADWORKS_ID)).toMatchObject({
      content_hash: second!.content_hash,
      revision: 2,
    });
    expect(
      await sql`SELECT record_id FROM conditions.binding_queue WHERE record_id = ${ROADWORKS_ID}`,
    ).toHaveLength(0);

    // A 304 advances checked time only.
    const validated = await ingest("", { status: 304, now: "2026-09-12T07:20:00.000Z" });
    expect(validated.outcome).toBe("validated_unchanged");
    expect(await stored(ROADWORKS_ID)).toMatchObject({
      content_hash: second!.content_hash,
      revision: 2,
    });

    // A failed fetch preserves the last-good publication.
    const failing = (async () => {
      throw new Error("upstream unreachable");
    }) as unknown as typeof fetch;
    const failed = await runSource(ndwFeed, {
      sql,
      fetch: failing,
      lookup: fakeLookup,
      now: () => "2026-09-12T07:22:00.000Z",
      model: MODEL,
    });
    expect(failed.error).toBeDefined();
    expect(await ids()).toHaveLength(4);

    // Every read's freshness deadline is NDW's own 300 seconds past its last
    // successful check; the orphan sweep still keeps the situations until the
    // source's 3600-second threshold, then ends them as expired.
    const [status] = await sql<{ last_network_success_at: Date; freshness_deadline: Date }[]>`
      SELECT last_network_success_at, freshness_deadline FROM conditions.source_status
       WHERE source = ${SOURCE}`;
    expect(status!.freshness_deadline.getTime() - status!.last_network_success_at.getTime()).toBe(
      300_000,
    );
    await sql`UPDATE conditions.source_status
      SET last_success_at = now() - interval '301 seconds' WHERE source = ${SOURCE}`;
    await sweep();
    expect(await ids()).toHaveLength(4);

    await sql`UPDATE conditions.source_status
      SET last_success_at = now() - interval '3601 seconds' WHERE source = ${SOURCE}`;
    await sweep();
    expect(await ids()).toEqual([]);
    expect((await stored(ROADWORKS_ID))?.tombstone_reason).toBe("expired");
  }, 240_000);

  it("keeps the open-ended lorry record despite an old source update time", async () => {
    await seed();
    await sql`UPDATE conditions.source_status SET last_success_at = now() WHERE source = ${SOURCE}`;
    const lorry = await stored(LORRY_POSITIVE_ID);
    expect((lorry!.record["validity"] as Record<string, unknown>)["end"]).toBeUndefined();
    const [window] = await sql<{ valid_to: Date | null }[]>`
      SELECT valid_to FROM conditions.situation_effect WHERE situation_id = ${LORRY_POSITIVE_ID}`;
    expect(window!.valid_to).toBeNull();
    await sweep();
    expect(await ids()).toContain(LORRY_POSITIVE_ID);
  }, 180_000);

  it("rejects a candidate where a published record can no longer be located", async () => {
    await seed();
    const before = await ids();
    const roadworks = await stored(ROADWORKS_ID);
    // Synthetic: the height record keeps its id but loses every locator.
    const unlocatable = xml.replace(
      /<sit:locationReference xsi:type="loc:ItineraryByIndexedLocations">[\s\S]*?<\/sit:locationReference>(<sit:operatorActionStatus>implemented<\/sit:operatorActionStatus><sit:complianceOption>mandatory<\/sit:complianceOption><sit:forVehiclesWithCharacteristicsOf><com:heightCharacteristic>)/,
      "$1",
    );
    const failed = await ingest(unlocatable, { now: "2026-09-12T07:16:00.000Z" });
    // The record is still published, so its situation keeps the height
    // restriction rather than silently losing it.
    expect(await effect(HEIGHT)).toBeDefined();
    expect(await stored(ROADWORKS_ID)).toMatchObject({
      content_hash: roadworks!.content_hash,
      revision: roadworks!.revision,
    });
    expect(failed.error).toBeDefined();
    expect(await ids()).toEqual(before);
  }, 180_000);

  it("withdraws a record only when it leaves an accepted snapshot", async () => {
    await seed();
    const withoutLorry = xml.replace(
      /<sit:situation id="NLRWS_0005406494">[\s\S]*?<\/sit:situation>/,
      "",
    );
    const result = await ingest(withoutLorry, { now: "2026-09-12T07:16:00.000Z" });
    expect(result.error).toBeUndefined();
    const remaining = await ids();
    expect(remaining).not.toContain(LORRY_NEGATIVE_ID);
    expect(remaining).toContain(ROADWORKS_ID);
    expect((await stored(LORRY_NEGATIVE_ID))?.tombstone_reason).toBe("withdrawn");
  }, 180_000);

  it("propagates a revision from 536 to 537 to the lorry record and effect", async () => {
    await seed();
    const revised = xml.replace(
      '<sit:situationRecord xsi:type="sit:RoadOrCarriagewayOrLaneManagement" id="NLRWS_0005382945_1" version="536"><sit:situationRecordCreationTime>2026-08-16T05:15:13.121025Z</sit:situationRecordCreationTime><sit:situationRecordVersionTime>2026-09-12T04:35:25.588336Z</sit:situationRecordVersionTime><sit:probabilityOfOccurrence>certain</sit:probabilityOfOccurrence>',
      '<sit:situationRecord xsi:type="sit:RoadOrCarriagewayOrLaneManagement" id="NLRWS_0005382945_1" version="537"><sit:situationRecordCreationTime>2026-08-16T05:15:13.121025Z</sit:situationRecordCreationTime><sit:situationRecordVersionTime>2026-09-12T05:35:25.588336Z</sit:situationRecordVersionTime><sit:probabilityOfOccurrence>certain</sit:probabilityOfOccurrence>',
    );
    const result = await ingest(revised, { now: "2026-09-12T07:16:00.000Z" });
    expect(result.error).toBeUndefined();
    const lorry = await stored(LORRY_POSITIVE_ID);
    expect((lorry!.record["provenance"] as Record<string, unknown>)["recordVersion"]).toBe("537");
    expect((await effect(LORRY_POSITIVE))?.["sourceRecordRef"]).toBe("NLRWS_0005382945_1/537");
  }, 180_000);
});

describe("ndw binding and publication through the real graph and routes", () => {
  type Condition = { id: string; routing_evidence: { reason_codes: string[] } };

  /** A conditional effect may be listed only as evidence, with the reasons it does not route. */
  function expectNoConditionalRouted(body: { conditions: Condition[] }): void {
    for (const condition of body.conditions.filter((c) => CONDITIONAL.includes(c.id))) {
      expect(condition.routing_evidence.reason_codes, condition.id).not.toEqual([]);
    }
  }

  /**
   * Make a source's freshness current against wall-clock evaluation. The
   * publication routes evaluate at the real `now`, while the frozen fixture is
   * ingested at its own capture instant, so both checked-time columns are moved
   * forward explicitly rather than letting the record read as stale.
   */
  async function markFresh(source: string): Promise<void> {
    await sql`UPDATE conditions.source_status
      SET last_success_at = now(), last_network_success_at = now(),
          freshness_deadline = now() + interval '300 seconds'
      WHERE source = ${source}`;
  }

  async function seedAndBind(): Promise<void> {
    await seed();
    await markFresh(SOURCE);
    await drainBindingQueue(sql, { now: () => CHECKED_AT, env: ENV, limit: 500 });
  }

  it("binds the height situation ambiguously and establishes no restriction extent", async () => {
    await seedAndBind();
    // Only the situation's own location is placed, and only ambiguously. A
    // conditional effect binds on its own only for its direction, at that
    // same location: no restriction extent of its own, and nothing routes.
    expect(await ownBinding(ROADWORKS_ID)).toEqual(roadworksBindings(1));
    const spans = await sql<{ effect_id: string; spans: string[] }[]>`
      SELECT effect_id, array_agg(segment_id ORDER BY seq) AS spans
        FROM conditions.record_segment
       WHERE record_class = 'situation' AND record_id = ${ROADWORKS_ID}
       GROUP BY effect_id ORDER BY effect_id`;
    expect(spans.map((row) => row.effect_id)).toEqual(
      roadworksBindings(1).map((row) => row.effect_id),
    );
    expect(spans[0]!.spans.length).toBeGreaterThan(0);
    for (const { spans: own } of spans.slice(1)) expect(own).toEqual(spans[0]!.spans);
    const [countRow] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.record_binding
       WHERE record_class = 'situation' AND effect_id <> ''
         AND status IN ('exact', 'likely')`;
    expect(countRow?.n).toBe(0);
  }, 180_000);

  it("stores every conditional record with its provenance and source direction", async () => {
    await seedAndBind();
    for (const id of CONDITIONAL) expect(await effect(id), id).toBeDefined();
    // Collocated situations with distinct identities all survive.
    expect(await ids()).toContain(OBSTRUCTION_ID);

    const height = await effect(HEIGHT);
    expect(height).toMatchObject({
      kind: "closure",
      applicability: {
        kind: "classes",
        include: [
          { when: [{ dimension: "height", operator: "gt", value: { value: 4.5, unit: "m" } }] },
        ],
      },
      direction: { basis: "alert_c", value: "positive" },
      sourceRecordRef: "RWS01_M1080891_NARROW_LANES_D2_WWA/133",
    });
    expect((await stored(ROADWORKS_ID))!.record["provenance"]).toMatchObject({
      sourceId: SOURCE,
      recordVersion: "133",
      attribution: {
        license: "CC0-1.0",
        licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
        provider: "NDW / Rijkswaterstaat",
      },
    });

    expect(await effect(LORRY_POSITIVE)).toMatchObject({
      applicability: { kind: "classes", include: [{ class: "truck" }] },
    });
    expect((await stored(LORRY_POSITIVE_ID))!.record["headline"]).toEqual([
      {
        lang: "nl",
        text: "Verbod voor vrachtverkeer en autobussen (>3500kg). Lijnbussen toegestaan.",
      },
    ]);
  }, 180_000);

  it("routes no conditional record, and exports one only with its condition stated", async () => {
    await seedAndBind();
    const instance = await app();
    try {
      const segments = await instance.inject({
        method: "GET",
        url: `/segments/conditions.json?bbox=${NL_BBOX}`,
      });
      expect(segments.statusCode).toBe(200);
      expectNoConditionalRouted(segments.json() as { conditions: Condition[] });

      const exclusions = await instance.inject({
        method: "GET",
        url: `/valhalla/exclusions.json?bbox=${NL_BBOX}`,
      });
      expect(exclusions.statusCode).toBe(200);
      const body = exclusions.json() as {
        exclude_locations: unknown[];
        exclude_polygons: unknown[];
        speed_caps: unknown[];
        routing_evidence: { conditions: Condition[] };
      };
      expect(body.exclude_locations).toEqual([]);
      expect(body.exclude_polygons).toEqual([]);
      expect(body.speed_caps).toEqual([]);
      expectNoConditionalRouted(body.routing_evidence);

      // DATEX states each closure with the vehicles it applies to, as the
      // source does, so neither is an unconditional closure there; TraFF has
      // no way to say so and leaves them out.
      const datex = await instance.inject({
        method: "GET",
        url: `/datex2/situations.xml?bbox=${NL_BBOX}`,
      });
      expect(datex.statusCode).toBe(200);
      const record = (id: string) =>
        new RegExp(
          `<sit:situationRecord[^>]*id="${id}"[^>]*>[\\s\\S]*?</sit:situationRecord>`,
        ).exec(datex.body)?.[0];
      expect(record("RWS01_M1080891_NARROW_LANES_D2_WWA")).toMatch(
        /<sit:forVehiclesWithCharacteristicsOf>\s*<com:heightCharacteristic>\s*<com:comparisonOperator>greaterThan<\/com:comparisonOperator>\s*<com:vehicleHeight>4\.5<\/com:vehicleHeight>/,
      );
      expect(record("NLRWS_0005382945_1")).toMatch(
        /<sit:forVehiclesWithCharacteristicsOf>\s*<com:vehicleType>lorry<\/com:vehicleType>\s*<\/sit:forVehiclesWithCharacteristicsOf>\s*<sit:roadOrCarriagewayOrLaneManagementType>roadClosed</,
      );

      const traff = await instance.inject({ method: "GET", url: `/traff.xml?bbox=${NL_BBOX}` });
      expect(traff.statusCode).toBe(200);
      for (const id of ["RWS01_M1080891_NARROW_LANES_D2_WWA", "NLRWS_0005382945_1"]) {
        expect(traff.body, id).not.toContain(id);
      }
      expect(traff.body).not.toContain("Verbod voor vrachtverkeer");
    } finally {
      await instance.close();
    }
  }, 180_000);

  it("still applies an independently bound unconditional control", async () => {
    await seedAndBind();
    // The control runs through the same acquisition path as NDW so it carries
    // real rights, freshness and a binding, and it lies on a way this graph
    // actually imported. Without it, "no conditional effect" could pass simply
    // because nothing in this region produces a shared effect at all.
    const control = await runSource(controlFeed, {
      sql,
      fetch: serveXml(controlXml()),
      lookup: fakeLookup,
      now: () => CHECKED_AT,
      model: MODEL,
    });
    expect(control.error).toBeUndefined();
    await markFresh(CONTROL_SOURCE);
    await drainBindingQueue(sql, { now: () => CHECKED_AT, env: ENV, limit: 500 });

    const instance = await app();
    try {
      const segments = await instance.inject({
        method: "GET",
        url: `/segments/conditions.json?bbox=${NL_BBOX}`,
      });
      const body = segments.json() as { conditions: Condition[] };
      const closure = body.conditions.find(
        (c) =>
          c.id === `oc:situation:${CONTROL_SOURCE}:CONTROL_SITUATION#CONTROL_CLOSURE_1/closure`,
      );
      expect(closure?.routing_evidence.reason_codes).toEqual([]);
      expectNoConditionalRouted(body);
    } finally {
      await instance.close();
      await writeSituations(sql, CONTROL_SOURCE, []);
      await sql`DELETE FROM conditions.source_status WHERE source = ${CONTROL_SOURCE}`;
    }
  }, 180_000);
});
