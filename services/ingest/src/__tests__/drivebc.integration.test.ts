import { readFileSync } from "node:fs";
import type { CamerasCatalogFeed } from "@openconditions/cameras";
import { camerasReaders } from "@openconditions/cameras/test/readers";
import { productionRegistry } from "@openconditions/model-registry";
import { syncSources, writeSnapshot } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, test } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

const source = repoFeed("ca-bc-drivebc-cameras");
const feed = {
  ...source,
  disabled: undefined,
  snapshot: {
    ...source.snapshot!,
    completeness: "complete" as const,
    qualification: "qualified" as const,
    minimumRecords: 1,
  },
};
const capturedBytes = readFileSync(
  new URL("../../../../packages/cameras/src/__tests__/fixtures/ca-bc-drivebc.csv", import.meta.url),
);
// Keep the captured inventory intact; distinguish credits in this synthetic lifecycle variant.
const bytes = Buffer.from(
  capturedBytes
    .toString("utf8")
    .replace(/^(521,520,.*?),,Lower Mainland/m, "$1,Synthetic north-view credit,Lower Mainland"),
);
const lines = bytes.toString("utf8").split("\n");
const oneView = Buffer.from(lines.filter((line) => !line.startsWith("521,")).join("\n"));
const withoutGroup520 = Buffer.from(
  lines.filter((line) => line.split(",")[1] !== "520").join("\n"),
);
const FEATURE = "oc:feature:ca-bc-drivebc-cameras:520";
type Component = { key: string; details: Record<string, unknown> };
type Reading = {
  componentKey: string;
  property: string;
  result: { value: Record<string, unknown> };
  provenance: { attribution: Record<string, unknown> };
};
type Body = {
  records: {
    id: string;
    components: Component[];
    provenance: { attribution: Record<string, unknown> };
  }[];
  latest: Record<string, Reading[]>;
};
const currentCanonical = async (): Promise<Body> => {
  const res = await app.inject({
    url: "/features?kind=camera&canonical=1&expand=components,latest&bbox=-140,48,-114,61",
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
function assertViews(body: Body, featureId: string, prefix: string, ids: string[]) {
  const feature = body.records.find((r) => r.id === featureId)!;
  expect(feature).toBeDefined();
  const components = new Map(feature.components.map((c) => [c.key, c]));
  const readings = new Map(body.latest[featureId]!.map((r) => [r.componentKey, r]));
  for (const id of ids) {
    const credit = id === "521" ? "Synthetic north-view credit" : undefined;
    const details = components.get(prefix + id)!.details;
    expect(details).toMatchObject({
      detailUrl: `https://www.drivebc.ca/cameras/${id}`,
      imageRedistribution: "allowed",
    });
    expect(details.credit).toBe(credit);
    expect(details).not.toHaveProperty("refreshSec");
    const reading = readings.get(prefix + id)!;
    expect(reading.property).toBe("camera.image");
    expect(reading.result.value).toEqual({
      v: 1,
      status: "unknown",
      imageUrl: `https://www.drivebc.ca/images/${id}.jpg`,
    });
    expect(reading.provenance.attribution).toMatchObject({
      provider: feed.attribution,
      license: "LicenseRef-OGL-BC",
      licenseUrl: "https://pub.data.gov.bc.ca/license/OGL-vbc2.0.pdf",
      publisher: { name: credit ?? feed.attribution, url: `https://www.drivebc.ca/cameras/${id}` },
    });
  }
}
let db: TestDatabase;
let app: FastifyInstance;
let now = "2026-11-07T01:00:00Z";
const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];
const serve = (body: Buffer) =>
  (async () =>
    new Response(new Uint8Array(body), {
      headers: { "content-type": "text/csv" },
    })) as typeof fetch;
beforeAll(async () => {
  db = await createTestDatabase();
  await syncSources(db.sql, [feed]);
  app = Fastify();
  registerScope(app, "test-token");
  registerApiRoutes(app, db.sql, {
    catalog: { sources: [feed] },
    registry: productionRegistry(),
    now: () => new Date(now),
  });
  await app.ready();
}, 120000);
afterAll(async () => {
  await app?.close();
  await db?.close();
});

test("actual pipeline publishes public view credits and keeps last good inventory on qualification failure", async () => {
  const deps = { sql: db.sql, lookup, now: () => now, fetch: serve(bytes) };
  // DriveBC publishes daily. Its request allowance uses the database's UTC
  // day, which does not advance when the fixture clock does.
  const nextDay = async () => {
    now = new Date(Date.parse(now) + 86_400_000).toISOString();
    await db.sql`UPDATE conditions.provider_account SET opened_at = opened_at - interval '24 hours'
      WHERE key = ${`daily source ${feed.id}`}`;
  };
  const first = await runSource(feed, deps);
  expect(first.error).toBeUndefined();
  const response = await app.inject({
    url: "/features?kind=camera&expand=components,latest&bbox=-140,48,-114,61",
  });
  expect(response.statusCode, response.body).toBe(200);
  assertViews(response.json(), FEATURE, "", ["520", "521"]);
  const publicFeature = (response.json() as Body).records.find((r) => r.id === FEATURE)!;
  expect(publicFeature.provenance.attribution.rights).toMatchObject({
    source_redistribution: "yes",
    derived_redistribution: "yes",
    commercial_use: "yes",
    attribution_required: "yes",
    retention: "yes",
    evidence_version: "LicenseRef-OGL-BC",
  });
  const sources = await app.inject({ url: "/sources" });
  expect(sources.statusCode).toBe(200);
  expect(sources.body).toContain("LicenseRef-OGL-BC");
  const held =
    await db.sql`SELECT id, revision, content_hash FROM conditions.feature WHERE source_id = ${feed.id} ORDER BY id`;
  await nextDay();
  const pending = await runSource(
    { ...feed, snapshot: { ...source.snapshot!, qualification: "pending" } },
    deps,
  );
  expect(pending.error).toMatch(/qualification pending/);
  await nextDay();
  const empty = await runSource(feed, { ...deps, fetch: serve(Buffer.from("id,cam_group\n")) });
  expect(empty.error).toMatch(/CSV below qualified minimum/);
  await nextDay();
  const truncated = await runSource(feed, {
    ...deps,
    fetch: serve(Buffer.from('id,cam_group\n1,"unterminated')),
  });
  expect(truncated.error).toMatch(/unterminated CSV quote/);
  await nextDay();
  const unavailable = await runSource(feed, {
    ...deps,
    fetch: (async () => new Response("unavailable", { status: 503 })) as typeof fetch,
  });
  expect(unavailable.error).toMatch(/HTTP 503/);
  const after = await app.inject({
    url: "/features?kind=camera&expand=components,latest&bbox=-140,48,-114,61",
  });
  expect(after.statusCode).toBe(200);
  expect(
    await db.sql`SELECT id, revision, content_hash FROM conditions.feature WHERE source_id = ${feed.id} ORDER BY id`,
  ).toEqual(held);
  // The held inventory is older than its two-day validity. Revalidate it
  // before checking which views are visible alongside another publisher.
  await nextDay();
  expect((await runSource(feed, deps)).error).toBeUndefined();
  // Synthetic independent CSV publisher at the same site, with a distinct view.
  // Equal rank falls back to lexical feature id, making DriveBC the non-survivor.
  const peer = { ...feed, id: "aa-camera-peer" };
  await syncSources(db.sql, [feed, peer]);
  const peerBytes = Buffer.from(
    [lines[0], lines.find((line) => line.startsWith("520,"))!.replace(/^520,/, "9000,")].join("\n"),
  );
  expect((await runSource(peer, { ...deps, fetch: serve(peerBytes) })).error).toBeUndefined();
  const [cluster] =
    await db.sql`SELECT * FROM conditions.feature_canonical WHERE ${FEATURE} = ANY(member_ids)`;
  expect(cluster!.member_ids.slice().sort()).toEqual(["oc:feature:aa-camera-peer:520", FEATURE]);
  expect(cluster!.survivor_id).toBe("oc:feature:aa-camera-peer:520");
  const canonicalId = cluster!.canonical_feature_id as string;
  const canonical = await currentCanonical();
  assertViews(canonical, canonicalId, `${feed.id}/`, ["520", "521"]);

  await nextDay();
  expect((await runSource(feed, { ...deps, fetch: serve(oneView) })).error).toBeUndefined();
  const [surviving] =
    await db.sql`SELECT tombstone_reason, record FROM conditions.feature WHERE id = ${FEATURE}`;
  expect(surviving!.tombstone_reason).toBeNull();
  expect(surviving!.record.components.map((c: { key: string }) => c.key)).toEqual(["520"]);
  const ended =
    await db.sql`SELECT reading FROM conditions.observation_latest WHERE feature_id = ${FEATURE} AND component_key = '521' AND source_id = ${feed.id}`;
  expect(ended).toHaveLength(1);
  expect(new Date(ended[0]!.reading.validUntil).getTime()).toBe(new Date(now).getTime());
  const current = await currentCanonical();
  assertViews(current, canonicalId, `${feed.id}/`, ["520"]);
  expect(
    current.records.find((r) => r.id === canonicalId)!.components.map((c) => c.key),
  ).not.toContain(`${feed.id}/521`);
  expect(current.latest[canonicalId]!.map((r) => r.componentKey)).not.toContain(`${feed.id}/521`);

  await nextDay();
  const withdrawn = await runSource(feed, { ...deps, fetch: serve(withoutGroup520) });
  expect(withdrawn.error).toBeUndefined();
  const rows =
    await db.sql`SELECT tombstone_reason FROM conditions.feature WHERE source_id = ${feed.id} AND id = 'oc:feature:ca-bc-drivebc-cameras:520'`;
  expect(rows[0]?.tombstone_reason).toBe("withdrawn");
});

test("an explicit unapproved upstream licence is retained for operators but rejected publicly", async () => {
  const restricted = { ...feed, id: "zz-unapproved-camera" } as CamerasCatalogFeed;
  await syncSources(db.sql, [feed, restricted]);
  const parsed = camerasReaders.csv!.parse(
    restricted,
    { main: [bytes] },
    {
      fetchedAt: now,
      cadenceSec: 86400,
      reference: {},
    },
  );
  for (const record of [...parsed.features, ...parsed.observations]) {
    (record.provenance as Record<string, unknown>).upstream = [
      { publisher: "Synthetic unapproved upstream", license: "NOASSERTION" },
    ];
  }
  const written = await writeSnapshot(db.sql, restricted.id, parsed, {
    registry: productionRegistry(),
    instanceId: "test.local",
    now,
    complete: false,
  });
  expect(written.rejected).toEqual([]);
  const url = "/features?kind=camera&expand=components,latest&bbox=-140,48,-114,61";
  const publicResponse = await app.inject({ url });
  expect(publicResponse.statusCode).toBe(200);
  expect(
    (publicResponse.json() as Body).records.some((r) =>
      r.id.startsWith(`oc:feature:${restricted.id}:`),
    ),
  ).toBe(false);
  const operator = await app.inject({ url, headers: { authorization: "Bearer test-token" } });
  expect(operator.statusCode).toBe(200);
  const body = operator.json() as Body;
  const id = `oc:feature:${restricted.id}:520`;
  expect(body.records.find((r) => r.id === id)).toBeDefined();
  expect(body.latest[id]).toHaveLength(2);
});

test("enabled partial catalogue retains missing groups on shrink", async () => {
  expect(source.disabled).toBeUndefined();
  expect(source.snapshot?.completeness).toBe("partial");
  const partial = {
    ...source,
    id: "partial-drivebc",
    snapshot: { ...source.snapshot!, minimumRecords: 1 },
  };
  await syncSources(db.sql, [feed, partial]);
  const deps = { sql: db.sql, lookup, now: () => now, fetch: serve(bytes) };
  expect((await runSource(partial, deps)).error).toBeUndefined();
  expect(
    (await runSource(partial, { ...deps, fetch: serve(withoutGroup520) })).error,
  ).toBeUndefined();
  const [held] =
    await db.sql`SELECT tombstone_reason FROM conditions.feature WHERE id = 'oc:feature:partial-drivebc:520'`;
  expect(held?.tombstone_reason).toBeNull();
  const heldReadings =
    await db.sql`SELECT reading FROM conditions.observation_latest WHERE feature_id = 'oc:feature:partial-drivebc:520'`;
  expect(heldReadings).toHaveLength(2);
  for (const row of heldReadings) expect(row.reading.validUntil).toBeUndefined();
});

test("partial present-group shrink never exposes readings for removed components", async () => {
  const partial = {
    ...source,
    id: "partial-view-drivebc",
    snapshot: { ...source.snapshot!, minimumRecords: 1 },
  };
  await syncSources(db.sql, [feed, partial]);
  const deps = { sql: db.sql, lookup, now: () => now, fetch: serve(bytes) };
  expect((await runSource(partial, deps)).error).toBeUndefined();
  expect((await runSource(partial, { ...deps, fetch: serve(oneView) })).error).toBeUndefined();
  const id = `oc:feature:${partial.id}:520`;
  const held =
    await db.sql`SELECT reading FROM conditions.observation_latest WHERE feature_id = ${id}`;
  expect(held).toHaveLength(2);
  for (const row of held) expect(row.reading.validUntil).toBeUndefined();
  const [cluster] = await db.sql<{ canonical_feature_id: string; survivor_id: string }[]>`
    SELECT canonical_feature_id, survivor_id FROM conditions.feature_canonical WHERE ${id} = ANY(member_ids)`;
  expect(cluster).toBeDefined();
  for (const canonical of [false, true]) {
    const target = canonical ? cluster!.canonical_feature_id : id;
    const prefix = canonical && cluster!.survivor_id !== id ? `${partial.id}/` : "";
    const native = (key: string) => (prefix ? key.startsWith(prefix) : !key.includes("/"));
    for (const expand of ["latest", "components,latest"]) {
      const response = await app.inject({
        url: `/features?kind=camera&expand=${expand}&canonical=${canonical ? 1 : 0}&bbox=-140,48,-114,61&limit=1000`,
      });
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json() as Body;
      const station = body.records.find((r) => r.id === target);
      expect(station).toBeDefined();
      expect(body.latest[target]?.map((r) => r.componentKey).filter(native)).toEqual([
        `${prefix}520`,
      ]);
      if (expand.includes("components")) {
        expect(station!.components.map((c) => c.key).filter(native)).toEqual([`${prefix}520`]);
      }
      for (const feature of body.records) {
        if (expand.includes("components")) {
          const keys = new Set(feature.components.map((c) => c.key));
          for (const reading of body.latest[feature.id] ?? []) {
            expect(keys.has(reading.componentKey)).toBe(true);
          }
        }
      }
    }
  }
});

test.skipIf(!process.env.OC348_CAPTURE)(
  "full captured inventory qualifies through the worker and public API",
  async () => {
    const capture = process.env.OC348_CAPTURE;
    if (!capture) return;
    now = new Date().toISOString();
    const liveBytes = readFileSync(capture);
    const deps = { sql: db.sql, lookup, now: () => now, fetch: serve(liveBytes) };
    const result = await runSource(source, deps);
    expect(result.error).toBeUndefined();
    expect(result.rejected).toBe(0);
    const [counts] =
      await db.sql`SELECT count(*)::int AS n FROM conditions.feature WHERE source_id = ${source.id} AND tombstoned_at IS NULL`;
    expect(counts?.n).toBe(487);
    const response = await app.inject({
      url: "/features?kind=camera&expand=components,latest&bbox=-140,48,-114,61&limit=1000",
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain("LicenseRef-OGL-BC");
    expect(response.body).not.toContain('"imageAt"');
    expect(response.body).not.toContain('"refreshSec"');
  },
);
