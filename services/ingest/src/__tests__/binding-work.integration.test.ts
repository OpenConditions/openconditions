import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { bindRecords, drainBindingQueue } from "../pipeline/bind-records.js";
import { rebindOnBoot } from "../pipeline/rebind.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

const source = "de-autobahn-events";
const id = "oc:situation:de-autobahn-events:line";
const now = () => "2026-09-06T10:00:00.000Z";
const deps = {
  now,
  env: {
    SEGMENT_REGIONS: JSON.stringify([
      { id: "de-nw", bbox: [5.8, 50.3, 9.5, 52.6], tz: "Europe/Berlin" },
    ]),
  },
};
let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  await sql`INSERT INTO conditions.road_graph_state
    (singleton,generation,status,regions,highway_classes,pbf_provenance,imported_at,activated_at)
    VALUES (true,'g1','ready','[]','["motorway"]','[]',now(),now())`;
  await sql`INSERT INTO conditions.road_segment (segment_id, way_id, dir, geom, highway, ref, length_m, min_zoom, computed_at)
    VALUES ('10:f',10,'f',ST_GeomFromText('LINESTRING(6.80 51.2, 6.82 51.2)',4326),'motorway','A 46',1400,5,now())`;
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation,conditions.record_binding,conditions.record_segment,conditions.binding_queue CASCADE`;
  await writeSituations(sql, source, [situationDraft("line")]);
});
const queue = () =>
  sql`SELECT record_revision, attempts, last_error, next_attempt_at > now() AS delayed FROM conditions.binding_queue WHERE record_id=${id}`;

// Run a second writer at a deterministic transaction boundary. The reads,
// row locks, commits and queue settlement still go through PostgreSQL.
function interleave(when: "before" | "after", action: () => Promise<void>): postgres.Sql {
  let first = true;
  return new Proxy(sql, {
    get(target, key) {
      if (key !== "begin") return Reflect.get(target, key);
      return async (work: (tx: postgres.TransactionSql) => Promise<unknown>) => {
        const run = first;
        first = false;
        if (run && when === "before") await action();
        const result = await target.begin(work);
        if (run && when === "after") await action();
        return result;
      };
    },
  });
}
function failingResolver(client: postgres.Sql): postgres.Sql {
  return new Proxy(client, {
    apply(target, self, args) {
      if (args[0]?.[0]?.includes("FROM conditions.road_segment s"))
        throw new Error("temporary subgraph failure");
      return Reflect.apply(target, self, args);
    },
  });
}

test.each(["missing", "rebuilding"])(
  "probes at most one candidate while the graph is %s and binds on the next drain",
  async (state) => {
    await writeSituations(
      sql,
      source,
      ["line", "a", "b", "c"].map((key) => situationDraft(key)),
    );
    const reader = postgres(db.url, { max: 1 });
    try {
      await reader`BEGIN`;
      if (state === "missing") await reader`DELETE FROM conditions.road_graph_state`;
      else await reader`UPDATE conditions.road_graph_state SET status = 'rebuilding'`;
      expect((await drainBindingQueue(reader, deps)).attempted).toBe(0);
      expect(await rebindOnBoot(reader, deps)).toEqual({ rebound: 0 });
      // One candidate is enough to tell whether region settings need validation.
      const visits = await reader<{ relname: string; fetched: number }[]>`
        SELECT relname, (seq_tup_read + idx_tup_fetch)::int AS fetched
          FROM pg_stat_xact_user_tables WHERE schemaname = 'conditions'
           AND relname IN ('binding_queue', 'situation')`;
      expect(visits).toHaveLength(2);
      for (const row of visits) expect(row.fetched, row.relname).toBeLessThanOrEqual(1);
      expect(await reader`SELECT attempts FROM conditions.binding_queue`).toEqual(
        Array(4).fill({ attempts: 0 }),
      );
    } finally {
      await reader`ROLLBACK`;
      await reader.end();
    }
    expect((await drainBindingQueue(sql, deps)).bound).toBe(4);
    expect(await sql`SELECT 1 FROM conditions.binding_queue`).toHaveLength(0);
  },
);

test("validates regions only for work that would reach the binder without a graph", async () => {
  const invalid = { now, env: { SEGMENT_REGIONS: "[" } };
  await sql`UPDATE conditions.road_graph_state SET status = 'rebuilding'`;
  try {
    await expect(drainBindingQueue(sql, invalid)).rejects.toThrow(
      "SEGMENT_REGIONS is invalid JSON",
    );
    await expect(rebindOnBoot(sql, invalid)).rejects.toThrow("SEGMENT_REGIONS is invalid JSON");
    await sql`UPDATE conditions.binding_queue SET next_attempt_at = now() + interval '1 hour'`;
    expect((await drainBindingQueue(sql, invalid)).attempted).toBe(0);
    await sql`TRUNCATE conditions.situation CASCADE`;
    expect(await rebindOnBoot(sql, invalid)).toEqual({ rebound: 0 });
  } finally {
    await sql`UPDATE conditions.road_graph_state SET status = 'ready'`;
  }
});

test("an upgrade still retires old bindings during a graph rebuild", async () => {
  await bindRecords(sql, [id], deps);
  await sql`UPDATE conditions.record_binding SET resolver_version='old'`;
  await sql`UPDATE conditions.road_graph_state SET status='rebuilding'`;
  try {
    expect(await rebindOnBoot(sql, deps)).toEqual({ rebound: 0 });
    expect(await sql`SELECT status FROM conditions.record_binding`).toEqual([
      { status: "obsolete" },
    ]);
  } finally {
    await sql`UPDATE conditions.road_graph_state SET status='ready'`;
  }
  expect((await rebindOnBoot(sql, deps)).rebound).toBe(1);
});

test("a rebuild starting during a drain leaves the work queued for the new graph", async () => {
  const client = interleave("before", async () => {
    await sql`UPDATE conditions.road_graph_state SET status = 'rebuilding'`;
  });
  try {
    expect(await drainBindingQueue(client, deps)).toMatchObject({ bound: 0, writeErrors: 1 });
    expect(await queue()).toMatchObject([{ attempts: 0, delayed: false }]);
    await sql`UPDATE conditions.road_graph_state SET status = 'ready', generation = 'g2'`;
    expect((await drainBindingQueue(sql, deps)).bound).toBe(1);
    expect(await sql`SELECT graph_generation FROM conditions.record_binding`).toEqual([
      { graph_generation: "g2" },
    ]);
  } finally {
    await sql`UPDATE conditions.road_graph_state SET status = 'ready', generation = 'g1'`;
  }
});

test("a ready graph takes the oldest due records first, breaking ties by id", async () => {
  await writeSituations(
    sql,
    source,
    ["line", "a", "b", "c"].map((key) => situationDraft(key)),
  );
  await sql`UPDATE conditions.binding_queue SET next_attempt_at = CASE
    WHEN record_id = ${id} THEN now() - interval '1 hour'
    WHEN record_id LIKE '%:c' THEN now() + interval '1 hour' ELSE now() END`;
  expect((await drainBindingQueue(sql, { ...deps, limit: 2 })).bound).toBe(2);
  expect(await sql`SELECT record_id FROM conditions.binding_queue ORDER BY record_id`).toEqual([
    { record_id: `oc:situation:${source}:b` },
    { record_id: `oc:situation:${source}:c` },
  ]);
});

test("a resolver upgrade failure requeues acknowledged work and retries identical inputs", async () => {
  await bindRecords(sql, [id], deps);
  expect(await queue()).toHaveLength(0);
  await sql`UPDATE conditions.record_binding SET resolver_version='old'`;
  expect((await rebindOnBoot(failingResolver(sql), deps)).rebound).toBe(1);
  expect(await queue()).toMatchObject([
    { attempts: 1, last_error: "resolver_error", delayed: true },
  ]);
  await sql`UPDATE conditions.binding_queue SET next_attempt_at=now()`;
  expect(await drainBindingQueue(sql, deps)).toMatchObject({
    attempted: 1,
    bound: 1,
    skippedUnchanged: 0,
  });
  expect(await queue()).toHaveLength(0);
});
test("a queued failure backs off again on a second transient error and retries the same target", async () => {
  for (const attempts of [1, 2]) {
    expect((await drainBindingQueue(failingResolver(sql), deps)).attempted).toBe(1);
    expect(await queue()).toMatchObject([
      { attempts, last_error: "resolver_error", delayed: true },
    ]);
    expect((await drainBindingQueue(sql, deps)).attempted).toBe(0);
    await sql`UPDATE conditions.binding_queue SET next_attempt_at=now()`;
  }
  expect((await drainBindingQueue(sql, deps)).bound).toBe(1);
  expect(await queue()).toHaveLength(0);
});
test.each([false, true])(
  "settlement preserves a new publication after a binding write (resolver failed = %s)",
  async (fail) => {
    const client = interleave("after", async () => {
      await writeSituations(sql, source, [], "2026-09-06T10:05:00.000Z");
    });
    const result = await bindRecords(fail ? failingResolver(client) : client, [id], deps);
    if (fail) expect(result.byStatus).toEqual({ unresolved: 1 });
    else expect(result.bound).toBe(1);
    expect(result.writeErrors).toBe(0);
    expect(await queue()).toEqual([
      { record_revision: 2, attempts: 0, last_error: null, delayed: false },
    ]);
  },
);
test("a graph requeue at the same revision survives the old pass", async () => {
  const client = interleave("after", async () => {
    await sql`UPDATE conditions.binding_queue SET attempts=0, updated_at=now(), next_attempt_at=now()`;
  });
  await bindRecords(client, [id], deps);
  expect(await queue()).toMatchObject([{ record_revision: 1, attempts: 0, delayed: false }]);
});
test("an older tombstone pass cannot clear a restored binding and its spans", async () => {
  await bindRecords(sql, [id], deps);
  await writeSituations(sql, source, [], "2026-09-06T10:05:00.000Z");
  const client = interleave("before", async () => {
    await writeSituations(sql, source, [situationDraft("line")], "2026-09-06T10:10:00.000Z");
    expect((await bindRecords(sql, [id], deps)).bound).toBe(1);
    expect(await queue()).toHaveLength(0);
  });
  expect((await bindRecords(client, [id], deps)).cleared).toBe(0);
  expect(
    await sql`SELECT record_revision FROM conditions.record_binding WHERE record_id=${id}`,
  ).toEqual([{ record_revision: 3 }]);
  expect(await sql`SELECT segment_id FROM conditions.record_segment WHERE record_id=${id}`).toEqual(
    [{ segment_id: "10:f" }],
  );
});
