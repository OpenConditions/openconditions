import { buildRegistry, kernelModule } from "@openconditions/model";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listFeatures } from "../features.js";
import { listLatestObservations } from "../observations.js";
import { listOffers } from "../offers.js";
import type { QueryRunner } from "../query-runner.js";
import { listSituations } from "../situations.js";

/**
 * What a peer sent of a continent, asked for by the map of one town. Half the places
 * lie in a grid over Europe, and every 500th in the town.
 */
const N = 10_000;
const IN_TOWN = N / 500;
const TOWN: [number, number, number, number] = [30, 60, 30.2, 60.2];
const EUROPE: [number, number, number, number] = [-20, 30, 29, 59];
const registry = buildRegistry([kernelModule]);
const SOURCE = "peer-places";
const EPOCH = "11111111-1111-4111-8111-111111111111";

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  const { sql } = db;
  await sql`
    INSERT INTO conditions.peer_grant
      (ref, origin, source_id, selection, selection_hash, grant_id, generation, epoch, terms,
       authority_generation, state, baseline, base, base_version, expires_at, shown_until,
       readings_until, offers_until, records_until)
    SELECT 1, 'peer.example', ${SOURCE}, '{}', 'all', gen_random_uuid(), 1, ${EPOCH},
           '{"uses":["display"]}', 1, 'current', 1, 'base', 1, t, t, t, t, t
      FROM (SELECT now() + interval '5 days' AS t) soon`;
  await sql`
    INSERT INTO conditions.source_authority
      (source_id, logical_id, origin, generation, shown_origin, shown_generation, chosen_at, chosen_by)
    VALUES (${SOURCE}, ${SOURCE}, 'peer.example', 1, 'peer.example', 1, now(), 'test')`;
  await sql`
    CREATE TEMP TABLE place AS
      SELECT n, ST_SetSRID(CASE WHEN n % 500 = 0 THEN ST_MakePoint(30.1, 60.1)
               ELSE ST_MakePoint(-20 + (n * 73 % 4900) / 100.0, 30 + (n * 137 % 2900) / 100.0) END, 4326) AS geom
        FROM generate_series(1, ${N}::int) n`;
  for (const cls of ["situation", "feature", "offer"]) {
    await sql`
      INSERT INTO conditions.peer_record
        (class, origin, source_id, projection, record_id, epoch, version, digest, received_at, kind,
         domain, record_origin, geom, reach, record)
      SELECT ${cls}, 'peer.example', ${SOURCE}, 'public', ${cls} || lpad(n::text, 5, '0'), ${EPOCH}, 1,
             'd', now(), CASE n % 1000 WHEN 0 THEN 'rare' ELSE 'usual' END, 'places', 'feed', geom, geom,
             jsonb_build_object('id', ${cls} || lpad(n::text, 5, '0'), 'validity', '{"status":"active"}'::jsonb)
        FROM place`;
  }
  await sql`
    INSERT INTO conditions.peer_member
      (grant_ref, item, position, body_version, shared_version, baseline, class)
    SELECT 1, ref, ref, 1, 1, 1, class FROM conditions.peer_record`;
  await sql`
    INSERT INTO conditions.peer_series (origin, source_id, projection, subject_key, property,
      subject_kind, polled_state, template_hash, geom, template)
    SELECT 'peer.example', ${SOURCE}, 'public', 's' || n, 'traffic.speed', 'location', false, 'h', geom,
           '{"namespace":"peer.example","provenance":{"origin":"feed"}}' FROM place`;
  await sql`
    INSERT INTO conditions.peer_reading
      (series, version, effective_from, fetched_at, received_at, epoch, digest, reading)
    SELECT ref, 1, now(), now(), now(), ${EPOCH}, 'd', jsonb_build_object('id', subject_key)
      FROM conditions.peer_series`;
  await sql`
    INSERT INTO conditions.peer_member
      (grant_ref, item, position, body_version, shared_version, baseline, class)
    SELECT 1, ref, ref, 1, 1, 1, 'observation' FROM conditions.peer_series`;
  for (const table of ["peer_record", "peer_member", "peer_series", "peer_reading"])
    await sql.unsafe(`VACUUM ANALYZE conditions.${table}`);
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

type Page = { records: Record<string, unknown>[]; next: string | null };
type Asked = { bbox: [number, number, number, number]; cursor?: string; kinds?: string[] };
const reads: Record<string, (db: QueryRunner, q: Asked & { limit: number }) => Promise<Page>> = {
  situations: (r, q) => listSituations(r, { scope: "operator", ...q }),
  features: (r, q) => listFeatures(r, { scope: "operator", ...q }),
  offers: (r, q) => listOffers(r, { scope: "operator", ...q }),
  readings: ({ execute }, { kinds: _, ...q }) =>
    listLatestObservations({ execute }, registry, { scope: "operator", ...q }),
};

/** A page, and how many stored rows of what was received it visited. */
const watched = (read: (typeof reads)[string], q: Asked, limit = 50) =>
  db.sql.begin(async (tx: postgres.TransactionSql) => {
    const visits = async () => {
      const [row] = await tx<{ n: number }[]>`
        SELECT sum(seq_tup_read + idx_tup_fetch)::int AS n FROM pg_stat_xact_user_tables
         WHERE relname IN ('peer_record', 'peer_series', 'peer_member', 'peer_reading')`;
      return row!.n;
    };
    const before = await visits();
    const page = await read(
      { execute: async (query, params = []) => (await tx.unsafe(query, params as never)) as never },
      { ...q, limit },
    );
    return { page, visits: (await visits()) - before };
  });

describe.each(Object.keys(reads))("received %s in a box", (name) => {
  const read = reads[name]!;

  it("are found by where they are, and nothing else is looked at", async () => {
    const { page, visits } = await watched(read, { bbox: TOWN });
    expect(page.records).toHaveLength(IN_TOWN);
    expect(page.next).toBeNull();
    expect(visits).toBeLessThan(10 * IN_TOWN);
    const nowhere = await watched(read, { bbox: [60, 10, 61, 11] });
    expect(nowhere).toEqual({ page: { records: [], next: null }, visits: 0 });
  });
});

describe.each(["features", "offers"])("received %s in a wide box", (name) => {
  const read = reads[name]!;

  it("are checked no further than a page goes, and all come page by page", async () => {
    const first = await watched(read, { bbox: EUROPE });
    expect(first.page.records).toHaveLength(50);
    expect(first.visits).toBeLessThan(2000);
    const seen: unknown[] = [];
    let cursor: string | undefined;
    do {
      const { page } = await watched(read, { bbox: EUROPE, ...(cursor ? { cursor } : {}) }, 1500);
      seen.push(...page.records.map(({ id }) => id));
      cursor = page.next ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(N - IN_TOWN);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("are all found where another filter leaves few of them", async () => {
    const { page } = await watched(read, { bbox: [-20, 30, 31, 61], kinds: ["rare"] });
    expect(page).toMatchObject({ next: null, records: { length: N / 1000 } });
  });

  it("are given where the first form of a record that is held is no longer granted", async () => {
    const { sql } = db;
    const cls = name.slice(0, -1);
    const id = `${cls}00500`;
    await sql`
      INSERT INTO conditions.peer_record
        (class, origin, source_id, projection, record_id, epoch, version, digest, received_at, kind,
         domain, record_origin, geom, reach, record)
      SELECT class, origin, source_id, 'older', record_id, epoch, version, digest, received_at, kind,
             domain, record_origin, geom, reach, record
        FROM conditions.peer_record WHERE record_id = ${id}`;
    const { page } = await watched(read, { bbox: TOWN });
    expect(page.records.filter((record) => record["id"] === id)).toHaveLength(1);
  });
});

it("gives a query by SQL the same index for features and offers", async () => {
  for (const relation of ["peer_features", "peer_offers"]) {
    const plan = await db.sql.unsafe(
      `EXPLAIN SELECT id FROM conditions.${relation}(now())
        WHERE ST_Intersects(geom, ST_MakeEnvelope(${TOWN.join(", ")}, 4326))`,
    );
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain("peer_record_reach_idx");
  }
});
