import { CONTRIBUTOR_RECEIPT_VERSION } from "@openconditions/core";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { registerScope } from "../api/scope.js";
import { FeedStatusStore } from "../feed-status.js";
import {
  fuseSegmentSpeed,
  propagateSegmentSpeed,
  writeSensorObservations,
} from "../pipeline/segment-speed.js";
import { registerPublishRoutes } from "../publish-routes.js";
import { REPO_CATALOG } from "./helpers/catalog.js";
import { bindSite, type SiteReading, siteKey, writeSiteReadings } from "./helpers/flow-series.js";
import { mvtProperties } from "./helpers/mvt-properties.js";
import { speedsOfNow } from "./helpers/speeds-of-now.js";

let db: TestDatabase;
let sql: postgres.Sql;
const NOW = new Date(Date.now() - 60_000).toISOString();
const TOKEN = "operator-token-for-flow-permission-tests-0123456789";
beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
}, 120000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.segment_speed,conditions.segment_observation,conditions.sensor_segment,conditions.road_segment,conditions.observation_latest CASCADE`;
  await speedsOfNow(sql);
  await syncSources(sql, [
    {
      id: "native",
      domain: "roads",
      format: "native",
      product: "flow",
      tier: "authoritative",
      operator: "Native",
      license: "CC0-1.0",
      attribution: "Native",
      restricted: false,
      cadenceSec: 60,
      freshnessWindowSec: 900,
    },
  ]);
  await sql`INSERT INTO conditions.road_segment(segment_id,way_id,dir,geom,highway,ref,length_m,min_zoom,free_flow_kph,computed_at)
    VALUES ('1:f',1,'f',ST_GeomFromText('LINESTRING(5.1 52.1,5.11 52.1)',4326),'motorway','A',1000,5,100,${NOW}),
    ('2:f',2,'f',ST_GeomFromText('LINESTRING(5.11 52.1,5.12 52.1)',4326),'motorway','A',1000,5,100,${NOW})`;
});
afterAll(async () => {
  await db?.close();
});

async function seedSpeed(site: string, upstream: SiteReading["upstream"]) {
  await writeSiteReadings(
    sql,
    "native",
    [
      {
        site,
        speed: 40,
        at: NOW,
        geometry: { type: "Point", coordinates: [5.1, 52.1] },
        upstream,
      },
    ],
    NOW,
  );
  await bindSite(sql, siteKey("native", site), "1:f", NOW, 0, 1);
}

async function expectPublicSpeedWithheld(app: ReturnType<typeof Fastify>) {
  const geo = await app.inject("/segments.geojson?bbox=5,52,5.2,52.2");
  expect(geo.statusCode).toBe(200);
  const csv = await app.inject("/segments/speed.csv?bbox=5,52,5.2,52.2");
  expect(csv.statusCode).toBe(200);
  expect(csv.body).toBe("way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape");
  const [tile] = await sql`SELECT conditions.segment_flow(8,131,84,'{}'::json) AS mvt`;
  const { features } = geo.json() as { features: { properties: Record<string, unknown> }[] };
  for (const properties of [features.map((f) => f.properties), mvtProperties(tile!.mvt)]) {
    expect(properties.map((p) => p.segment_id).sort()).toEqual(["1:f", "2:f"]);
    for (const feature of properties) expect(feature.current_kph).toBeUndefined();
  }
}

it("withholds captured restricted upstream speed and its propagated estimate from every public flow surface", async () => {
  await seedSpeed("a", [{ publisher: "Restricted authority", license: "ODbL-1.0" }]);
  await writeSensorObservations(sql, () => NOW);
  await fuseSegmentSpeed(sql, () => NOW);
  await propagateSegmentSpeed(sql);
  const app = Fastify();
  registerScope(app, TOKEN);
  registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
  try {
    await expectPublicSpeedWithheld(app);
    const operatorGeo = (
      await app.inject({
        url: "/segments.geojson?bbox=5,52,5.2,52.2",
        headers: { authorization: `Bearer ${TOKEN}` },
      })
    ).json();
    expect(
      operatorGeo.features.map(
        (f: { properties: { current_kph: number } }) => f.properties.current_kph,
      ),
    ).toEqual([40, 40]);
  } finally {
    await app.close();
  }
});

it("hides speeds and estimates while an input source has a pending removal", async () => {
  await seedSpeed("a", [{ publisher: "Authority", license: "CC-BY-4.0" }]);
  await writeSensorObservations(sql, () => NOW);
  await fuseSegmentSpeed(sql, () => NOW);
  await propagateSegmentSpeed(sql);
  const app = Fastify();
  registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
  try {
    const [tile] = await sql`SELECT conditions.segment_flow(8,131,84,'{}'::json) AS mvt`;
    expect(mvtProperties(tile!.mvt).map((feature) => feature.current_kph)).toEqual([40, 40]);
    await sql`UPDATE conditions.source SET pending_removal =
      '{"properties":["traffic.speed"],"components":false,"situations":true,"history":true}'
      WHERE id='native'`;
    await expectPublicSpeedWithheld(app);
  } finally {
    await sql`UPDATE conditions.source SET pending_removal = NULL WHERE id='native'`;
    await app.close();
  }
});

it("uses exact acquired permission IDs and reevaluates the current classifier without catalogue credit inference", async () => {
  await seedSpeed("a", [
    { publisher: "Authority", license: "CC-BY-4.0" },
    { publisher: "Relay without independent terms" },
  ]);
  // Later template metadata is not evidence for the acquired measurement.
  await sql`UPDATE conditions.observation_latest SET template=jsonb_set(template,'{provenance,upstream}','[{"publisher":"Later metadata","license":"ODbL-1.0"}]'::jsonb)`;
  await writeSensorObservations(sql, () => NOW);
  await fuseSegmentSpeed(sql, () => NOW);
  await propagateSegmentSpeed(sql);
  const held =
    await sql`SELECT permission_licenses FROM conditions.segment_speed ORDER BY segment_id`;
  expect(held.map((row) => [...row.permission_licenses].sort())).toEqual([
    ["CC-BY-4.0", "CC0-1.0"],
    ["CC-BY-4.0", "CC0-1.0"],
  ]);
  const app = Fastify();
  registerPublishRoutes(app, sql, new FeedStatusStore(), REPO_CATALOG);
  try {
    const visible = await app.inject("/segments.geojson?bbox=5,52,5.2,52.2");
    expect(visible.headers["x-data-license"]).toBe("CC-BY-4.0, CC0-1.0, ODbL-1.0");
    expect(
      visible
        .json()
        .features.map((f: { properties: { current_kph: number } }) => f.properties.current_kph),
    ).toEqual([40, 40]);
    const csv = await app.inject("/segments/speed.csv?bbox=5,52,5.2,52.2");
    expect(csv.body).toContain(",40");
    expect(csv.headers["x-data-license"]).toBe("CC-BY-4.0, CC0-1.0, ODbL-1.0");
    const [visibleTile] = await sql`SELECT conditions.segment_flow(8,131,84,'{}'::json) AS mvt`;
    expect(mvtProperties(visibleTile!.mvt).map((feature) => feature.current_kph)).toEqual([40, 40]);
    await sql`DELETE FROM conditions.public_license_policy WHERE license='CC-BY-4.0'`;
    await expectPublicSpeedWithheld(app);
  } finally {
    await app.close();
  }
});

it("fails closed for missing receipts and unknown captured upstream licences", async () => {
  for (const [site, license] of [
    ["a", "LicenseRef-Unknown-Upstream"],
    ["b", "CC0-1.0"],
  ] as const) {
    await seedSpeed(site, [{ publisher: "Authority", license }]);
  }
  await sql`UPDATE conditions.observation_latest SET contributor_receipt_id=NULL WHERE subject_key=${siteKey("native", "b")}`;
  await writeSensorObservations(sql, () => NOW);
  await fuseSegmentSpeed(sql, () => NOW);
  const [row] =
    await sql`SELECT current_kph,permission_licenses,conditions.flow_public_licenses(permission_licenses) AS public FROM conditions.segment_speed`;
  expect(row!.current_kph).toBe(40);
  expect(row!.permission_licenses).toBeNull();
  expect(row!.public).toBe(false);
  const [unknown] =
    await sql`SELECT conditions.flow_public_licenses(ARRAY['CC0-1.0','LicenseRef-Unknown-Upstream']) AS public`;
  expect(unknown!.public).toBe(false);
});

it("SQL permission unions retain conflicting and missing nested source selectors instead of dropping them", async () => {
  for (const [id, nested] of [
    ["restricted-nested", { license: "ODbL-1.0" }],
    ["missing-nested", {}],
  ] as const) {
    const provenance = {
      sourceId: "native",
      attribution: { provider: "Native", license: "CC0-1.0" },
      upstream: [
        {
          publisher: "Custom upstream",
          license: "CC0-1.0",
          source: { sourceId: "external", attribution: nested },
        },
      ],
    };
    await sql`INSERT INTO conditions.contributor_receipt(id,version,contributors,provenance) VALUES(${id},${CONTRIBUTOR_RECEIPT_VERSION},'[]'::jsonb,${sql.json(provenance)})`;
    const [decision] =
      await sql`SELECT conditions.flow_public_licenses(conditions.flow_receipt_permissions(ARRAY[${id}],true,${CONTRIBUTOR_RECEIPT_VERSION})) AS public`;
    expect(decision!.public).toBe(false);
  }
});
