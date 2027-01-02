import { runMigrations } from "@openconditions/core/server";
import { syncSources } from "@openconditions/storage";
import {
  CONTRIBUTIONS_ROLE,
  contributionsRoleUrl,
  createTestDatabase,
  createTestRole,
  FEDERATION_ROLE,
  type TestDatabase,
  type TestRole,
  TILES_OWNER_ROLE,
} from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTRIBUTIONS_GRANTS, FEDERATION_GRANTS, privileges } from "../ops/consumer-grants.js";
import { speedsOfNow } from "./helpers/speeds-of-now.js";

/**
 * Every migrate grants OpenMapX's tile, contributions and federation
 * roles exactly what they use, by name, if they exist, through
 * `conditions.grant_consumer_roles()`. The integration run's server has all three
 * roles, created after the template was migrated.
 */

const TILE_GRANTS = [
  "column road_graph_state.generation SELECT",
  "column road_graph_state.singleton SELECT",
  "column road_graph_state.status SELECT",
  "function flow_osm_credit() EXECUTE",
  "function flow_public_licenses(licenses text[]) EXECUTE",
  "function instance_is_held() EXECUTE",
  "function segment_flow(z integer, x integer, y integer, query_params json) EXECUTE",
  "function segment_speeds_current() EXECUTE",
  "function this_database(OUT oid bigint, OUT cluster bigint) EXECUTE",
  "schema conditions USAGE",
  "table instance_identity SELECT",
  "table instance_recovery SELECT",
  "table public_license_policy SELECT",
  "table road_segment SELECT",
  "table segment_speed SELECT",
  "table segment_speed_publication SELECT",
  "table source SELECT",
].sort();

const databases: TestDatabase[] = [];
const roles: TestRole[] = [];
const clients: postgres.Sql[] = [];

afterAll(async () => {
  for (const client of clients.splice(0)) await client.end();
  for (const db of databases.splice(0)) await db.close();
  for (const role of roles.splice(0)) await role.drop();
}, 30_000);

/** A login role on `db`, kept until the suite ends. */
async function login(db: TestDatabase): Promise<{ role: TestRole; sql: postgres.Sql }> {
  const role = await createTestRole(db);
  roles.push(role);
  const sql = postgres(role.url, { max: 1, onnotice: () => {} });
  clients.push(sql);
  return { role, sql };
}

/** An empty database migrated as the ingest service's role does, which owns `conditions`. */
async function migratedAsIngest(): Promise<{ db: TestDatabase; ingest: postgres.Sql }> {
  const db = await createTestDatabase({ empty: true });
  databases.push(db);
  const { role, sql } = await login(db);
  await db.sql`CREATE EXTENSION postgis`;
  const [database] = await db.sql<{ name: string }[]>`SELECT current_database() AS name`;
  await db.sql.unsafe(`GRANT CREATE ON DATABASE "${database!.name}" TO "${role.name}"`);
  await runMigrations(role.url);
  return { db, ingest: sql };
}

describe("roles created before the first migrate", () => {
  let db: TestDatabase;
  let ingest: postgres.Sql;

  beforeAll(async () => {
    ({ db, ingest } = await migratedAsIngest());
  }, 120_000);

  it("receive exactly their grants", async () => {
    expect(await privileges(db.sql, FEDERATION_ROLE)).toEqual(FEDERATION_GRANTS);
    expect(await privileges(db.sql, TILES_OWNER_ROLE)).toEqual(TILE_GRANTS);
    expect(await privileges(db.sql, CONTRIBUTIONS_ROLE)).toEqual(CONTRIBUTIONS_GRANTS);
  });

  it("let no one but the owner run the grant function, which runs with its caller's rights", async () => {
    const fn = "conditions.grant_consumer_roles()";
    expect(
      await db.sql`
        SELECT has_function_privilege('public', ${fn}, 'EXECUTE') AS public,
          has_function_privilege(${TILES_OWNER_ROLE}, ${fn}, 'EXECUTE') AS tiles,
          has_function_privilege(${FEDERATION_ROLE}, ${fn}, 'EXECUTE') AS federation,
          has_function_privilege(${CONTRIBUTIONS_ROLE}, ${fn}, 'EXECUTE') AS contributions,
          p.prosecdef AS definer, p.proconfig AS config
        FROM pg_proc p WHERE p.oid = ${fn}::regprocedure`,
    ).toEqual([
      {
        public: false,
        tiles: false,
        contributions: false,
        federation: false,
        definer: false,
        config: ["search_path=pg_catalog, pg_temp"],
      },
    ]);
    // The ingest service's role owns it and calls it at every migrate.
    await expect(ingest`SELECT conditions.grant_consumer_roles()`).resolves.toBeDefined();
    // The contributions role may use the schema, but not call it.
    const contributions = postgres(contributionsRoleUrl(db), { max: 1, onnotice: () => {} });
    clients.push(contributions);
    await expect(contributions`SELECT conditions.grant_consumer_roles()`).rejects.toMatchObject({
      code: "42501",
      message: "permission denied for function grant_consumer_roles",
    });
  });

  it("segment_flow renders as a role holding only the tile grants", async () => {
    // A segment with a measurement under a public licence, written as ingest writes it.
    await syncSources(ingest, []);
    await ingest`
      INSERT INTO conditions.road_segment
        (segment_id, way_id, dir, geom, highway, length_m, min_zoom, free_flow_kph, computed_at)
      VALUES ('500:f', 500, 'f', ST_SetSRID(ST_GeomFromText('LINESTRING(5.1 52.1, 5.11 52.1)'), 4326),
        'motorway', 1000, 5, 100, now())`;
    await ingest`
      INSERT INTO conditions.segment_speed
        (from_fraction, to_fraction, segment_id, current_kph, free_flow_kph, speed_ratio, los, confidence, source_tier,
         contributing, is_estimated, observed_at, permission_licenses)
      VALUES (0, 1, '500:f', 50, 100, 0.5, 'heavy', 'measured', 'sensor', ARRAY['test-source'], false,
        now(), ARRAY['CC0-1.0'])`;
    await speedsOfNow(ingest);
    // As OpenMapX serves the tile: Martin's login may call only a function in
    // the schema tiles, which runs as the tile owner and calls segment_flow.
    // PostGIS stays in public here, as in the plain image.
    const martin = await login(db);
    await db.sql.unsafe(`
      CREATE SCHEMA tiles;
      GRANT USAGE ON SCHEMA tiles TO "${martin.role.name}", ${TILES_OWNER_ROLE};
      CREATE FUNCTION tiles.segment_flow(z integer, x integer, y integer, query_params json)
        RETURNS bytea LANGUAGE plpgsql STABLE STRICT PARALLEL SAFE SECURITY DEFINER
        SET search_path = pg_catalog, public, pg_temp
      AS $$ BEGIN RETURN conditions.segment_flow(z, x, y, query_params); END; $$;
      ALTER FUNCTION tiles.segment_flow(integer, integer, integer, json) OWNER TO ${TILES_OWNER_ROLE};
      REVOKE ALL ON FUNCTION tiles.segment_flow(integer, integer, integer, json) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION tiles.segment_flow(integer, integer, integer, json)
        TO "${martin.role.name}";
    `);
    const [served] = await martin.sql<{ tile: Buffer }[]>`
      SELECT tiles.segment_flow(8, 131, 84, '{}') AS tile`;
    const [direct] = await db.sql<{ tile: Buffer }[]>`
      SELECT conditions.segment_flow(8, 131, 84, '{}') AS tile`;
    expect(direct!.tile.includes("speed_ratio")).toBe(true);
    expect(served!.tile).toEqual(direct!.tile);

    // Nothing outside the contract is readable to the tile owner.
    await expect(
      db.sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE ${TILES_OWNER_ROLE}`);
        await tx`SELECT count(*) FROM conditions.reporter`;
      }),
    ).rejects.toMatchObject({ code: "42501" });
  }, 60_000);
});

it("a role created after the migrate gets its grants at the next migrate", async () => {
  // The template was migrated before the roles existed; a migrate with
  // nothing pending, as at the ingest service's next start, grants them.
  const db = await createTestDatabase();
  databases.push(db);
  expect(await privileges(db.sql, TILES_OWNER_ROLE)).toEqual([]);
  expect(await privileges(db.sql, CONTRIBUTIONS_ROLE)).toEqual([]);
  expect(await privileges(db.sql, FEDERATION_ROLE)).toEqual([]);
  await runMigrations(db.url);
  expect(await privileges(db.sql, FEDERATION_ROLE)).toEqual(FEDERATION_GRANTS);
  expect(await privileges(db.sql, TILES_OWNER_ROLE)).toEqual(TILE_GRANTS);
  expect(await privileges(db.sql, CONTRIBUTIONS_ROLE)).toEqual(CONTRIBUTIONS_GRANTS);
}, 60_000);
