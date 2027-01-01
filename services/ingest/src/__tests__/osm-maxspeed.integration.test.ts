import { sealInstanceId } from "@openconditions/core/server";
import {
  createTestDatabase,
  setPermissions,
  type TestDatabase,
} from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { denySources } from "../acquisition/deny.js";
import { runJob } from "../authority/auxiliary.js";
import { loadBaselineMap } from "../pipeline/baseline-store.js";
import { resolveOsmMaxspeed } from "../pipeline/osm-maxspeed.js";
import { testAuthority } from "./helpers/authority.js";
import { seedSpeedHour } from "./helpers/flow-series.js";

let db: TestDatabase;
let sql: postgres.Sql;

/** The Overpass interpreter the fallback is pointed at. */
const OVERPASS = "http://overpass:80/api/interpreter";

/**
 * A site the fallback can find: a speed series with a rolled-up hour in the
 * last week. A line site is located on the line (`ST_PointOnSurface`).
 */
async function seedSample(site: string, source: string): Promise<string> {
  const hour = new Date(Date.now() - 2 * 3_600_000);
  hour.setUTCMinutes(0, 0, 0);
  await sql`INSERT INTO conditions.source_approval (source_id,review,reviewed,execution,schedule,epoch,generation)
    VALUES (${source},'approved','{}','test','test',1,1) ON CONFLICT DO NOTHING`;
  return seedSpeedHour(sql, source, site, [70], hour, {
    type: "LineString",
    coordinates: [
      [24.9, 60.2],
      [24.91, 60.2],
    ],
  });
}

const overpass = JSON.stringify({
  elements: [{ type: "way", tags: { highway: "trunk", maxspeed: "100" } }],
});
const fetchFn = (async () => new Response(overpass, { status: 200 })) as unknown as typeof fetch;

/** Commits as a job does whose authority holds. */
const commit = <T>(write: (tx: postgres.TransactionSql) => Promise<T>) =>
  sql.begin(write) as Promise<T>;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
  await sealInstanceId(sql, "test.example.org");
});

afterAll(async () => {
  await db?.close();
}, 30_000);

afterEach(async () => {
  await sql`TRUNCATE conditions.source_approval`;
  await sql`DELETE FROM conditions.sensor_baseline`;
  await sql`TRUNCATE conditions.observation_latest CASCADE`;
});

const approvals = new Map(["src", "former"].map((id) => [id, { epoch: 1, generation: 1 }]));
function fixture(transport: typeof fetch) {
  return {
    approvals,
    fetchFor: (check: (tx: postgres.TransactionSql) => Promise<void>) =>
      (async (input, init) => {
        await sql.begin(check);
        return transport(input, init);
      }) as typeof fetch,
  };
}

describe("resolveOsmMaxspeed", () => {
  it("upserts an osm_maxspeed overall baseline for a sensor lacking any baseline", async () => {
    const key = await seedSample("1", "src");
    const queries: string[] = [];
    const urls: string[] = [];
    const recording = (async (url: string, init?: RequestInit) => {
      urls.push(url);
      queries.push(String(init?.body));
      return new Response(overpass, { status: 200 });
    }) as unknown as typeof fetch;
    const { updated } = await resolveOsmMaxspeed(sql, ["src"], {
      commit,
      ...fixture(recording),
      now: () => new Date().toISOString(),
      batchCap: 50,
      overpassUrl: OVERPASS,
    });
    expect(updated).toBe(1);
    expect(urls).toEqual([OVERPASS]);
    expect(queries[0]).toMatch(/around:30,60\.2,24\.9\d*\)/);
    const rows = await sql<
      { free_flow_kph: number; method: string; dow_bucket: number; source: string }[]
    >`SELECT free_flow_kph, method, dow_bucket, source FROM conditions.sensor_baseline
       WHERE subject_key = ${key}`;
    expect(rows[0]!.source).toBe("src");
    expect(rows[0]!.method).toBe("osm_maxspeed");
    expect(rows[0]!.dow_bucket).toBe(-1);
    expect(rows[0]!.free_flow_kph).toBe(100);
  }, 60_000);

  it("never applies an OSM reply for a site that moved in flight", async () => {
    const key = await seedSample("moving", "src");
    const result = await resolveOsmMaxspeed(sql, ["src"], {
      commit,
      now: () => new Date().toISOString(),
      batchCap: 1,
      overpassUrl: OVERPASS,
      ...fixture((async () => {
        await sql`UPDATE conditions.observation_latest SET location_changed_at=now(),
          template=jsonb_set(template,'{location,geometry,coordinates}','[[5,52],[5.01,52]]') WHERE subject_key=${key}`;
        return new Response(overpass);
      }) as typeof fetch),
    });
    expect(result.updated).toBe(0);
    expect((await loadBaselineMap(sql, "src")).has(key)).toBe(false);
  });

  it("never requests Overpass for a sensor with a derived baseline", async () => {
    const key = await seedSample("1", "src");
    await sql`
      INSERT INTO conditions.sensor_baseline
        (subject_key, source, dow_bucket, tod_bucket, free_flow_kph, method, sample_count, computed_at)
      VALUES (${key}, 'src', -1, -1, 100, 'derived', 0, now())
      ON CONFLICT DO NOTHING`;
    await sql`UPDATE conditions.sensor_baseline b SET location_hash=md5((l.template->'location')::text),
      valid_until=now()+interval '1 day' FROM conditions.observation_latest l WHERE b.subject_key=l.subject_key`;
    let calls = 0;
    const bad = (async () => {
      calls++;
      throw new Error("overpass down");
    }) as unknown as typeof fetch;
    const { updated } = await resolveOsmMaxspeed(sql, ["src"], {
      commit,
      ...fixture(bad),
      now: () => new Date().toISOString(),
      batchCap: 50,
      overpassUrl: OVERPASS,
    });
    expect(calls).toBe(0);
    expect(updated).toBe(0);
    const rows = await sql<{ method: string }[]>`
      SELECT method FROM conditions.sensor_baseline WHERE subject_key = ${key}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.method).toBe("derived");
  }, 30_000);

  it("asks for nothing without a source, and for no source it was not given", async () => {
    const own = await seedSample("9", "src");
    // Seeded first and sorted first, an earlier source must not use up the batch either.
    await seedSample("1", "former");
    await seedSample("2", "former");
    const asked = vi.fn(fetchFn);
    const run = (sources: string[]) =>
      resolveOsmMaxspeed(sql, sources, {
        commit,
        ...fixture(asked),
        now: () => new Date().toISOString(),
        batchCap: 1,
        overpassUrl: OVERPASS,
      });
    expect(await run([])).toEqual({ updated: 0 });
    expect(asked).not.toHaveBeenCalled();
    expect(await run(["src"])).toEqual({ updated: 1 });
    expect(asked).toHaveBeenCalledOnce();
    const rows = await sql<{ subject_key: string }[]>`
      SELECT subject_key FROM conditions.sensor_baseline`;
    expect(rows.map((r) => r.subject_key)).toEqual([own]);
  }, 30_000);

  it("tolerates a per-sensor Overpass failure without aborting the batch", async () => {
    await seedSample("1", "src");
    await seedSample("2", "src");
    let calls = 0;
    const flaky = (async () => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
      return new Response(overpass, { status: 200 });
    }) as unknown as typeof fetch;
    const { updated } = await resolveOsmMaxspeed(sql, ["src"], {
      commit,
      ...fixture(flaky),
      now: () => new Date().toISOString(),
      batchCap: 50,
      overpassUrl: OVERPASS,
    });
    expect(updated).toBe(1);
  }, 30_000);
});

it.each(["before", "pending", "retry", "decoded", "reapproved", "generation", "private"] as const)(
  "checks each location independently when a source changes (%s)",
  async (phase) => {
    const first = "changed";
    const control = "zz-control";
    const ids = [first, control];
    const approvals = new Map(ids.map((id) => [id, { epoch: 1, generation: 1 }]));
    await setPermissions(sql, first, {});
    await seedSample("1", first);
    await seedSample("2", first);
    await seedSample("3", control);
    const deny = async () => {
      if (phase === "private") {
        // The approval still stands. Deriving locally remains allowed,
        // disclosing either site to the interpreter does not.
        await setPermissions(sql, first, { redistribute: "no" });
        return;
      }
      if (phase === "generation") {
        await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${first}`;
        return;
      }
      await denySources(sql, "test.example.org", {
        actor: "cli:test",
        reason: "stop",
        ids: [first],
        uses: ["derive"],
      });
      if (phase === "reapproved") {
        await setPermissions(sql, first, {});
        await sql`UPDATE conditions.source_approval SET review='fresh' WHERE source_id=${first}`;
      }
    };
    if (phase === "before") await deny();
    const sent: string[] = [];
    const transport = (async (url: string | URL | Request) => {
      sent.push(String(url));
      if (sent.length === 1 && phase !== "before" && phase !== "decoded") {
        await deny();
        if (phase === "retry") return new Response(null, { status: 503 });
      }
      return new Response(overpass);
    }) as typeof fetch;
    const authority = await testAuthority(sql);
    let writes = 0;
    const result = await runJob(
      { sql, authority, fetch: transport },
      { name: "@osm-maxspeed" },
      (work) =>
        resolveOsmMaxspeed(sql, ids, {
          approvals,
          fetchFor: work.fetchFor,
          async commit(write) {
            if (++writes === 1 && phase === "decoded") await deny();
            return work.commit(write);
          },
          now: () => new Date().toISOString(),
          batchCap: 3,
          overpassUrl: ["https://93.184.216.34/query", "https://93.184.216.35/query"],
        }),
    );
    expect(result).toEqual({ updated: 1 });
    expect(sent).toHaveLength(phase === "before" ? 1 : 2);
    expect(await sql`SELECT source FROM conditions.sensor_baseline`).toEqual([{ source: control }]);
  },
);
