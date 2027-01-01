import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import type { IngestRole } from "@openconditions/core/server";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import type { PermittedFeed } from "../acquisition/permit.js";
import { qualifications } from "../capacity/telemetry.js";
import { FeedJob } from "../feed-job.js";
import { FeedStatusStore } from "../feed-status.js";
import { type RunResult, runSource } from "../pipeline/run.js";
import { approveFeed, testAuthority } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { testStorage } from "./helpers/storage.js";

const feed = repoFeed("fr-irve-charging");
const start = Date.parse("2026-10-06T03:00:00Z");
const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
let db: TestDatabase;

beforeEach(async () => {
  db = await createTestDatabase();
  const { sql } = db;
  await syncSources(sql, [feed]);
  await ensureObservationPartitions(sql, {
    now: new Date(start),
    classes: retentionClasses(productionRegistry()),
  });
  await sql`INSERT INTO conditions.instance_state (revision,capacity) VALUES (1,'{"databaseBytes":100000000000}')
    ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
});
afterEach(() => db.close());

const qualification = async () => (await qualifications(db.sql, [feed.id])).get(feed.id);

function answer(role: string, national: boolean) {
  const part = role === "main" ? "static" : role === "tariffs" ? "tariffs" : "dynamic";
  const csv = readFileSync(
    new URL(
      `../../../../packages/charging/src/__tests__/fixtures/irve-${part}.csv`,
      import.meta.url,
    ),
    "utf8",
  );
  if (!national || role === "status") return Buffer.from(csv);
  // Keep the five real sites and tariff joins. A column the reader skips gives
  // the two daily files their national decoded sizes without a large download.
  const [header, ...rows] = csv.trimEnd().split("\n");
  const prefix = `extra,${header}\n`;
  const suffix = `,${rows.join("\n,")}\n`;
  const body = Buffer.alloc(role === "main" ? 133_000_000 : 19_000_000, 120);
  body.write(prefix);
  body.write(suffix, body.length - Buffer.byteLength(suffix));
  return gzipSync(body, { level: 1 });
}

async function worker(src: PermittedFeed, role: IngestRole, national = false) {
  const { sql } = db;
  const calls: string[] = [];
  let now = at(0);
  let result: RunResult | undefined;
  await approveFeed(sql, src, role);
  const job = new FeedJob(src, {
    sql,
    statusStore: new FeedStatusStore(),
    deps: {
      sql,
      authority: await testAuthority(sql, role),
      storage: await testStorage(sql, role),
      fetchState: createFetchState(),
      now: () => now,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (input, init) => {
        const [name] = Object.entries(src.endpoints).find(([, e]) => e.url === String(input))!;
        const etag = new Headers(init?.headers).get("if-none-match");
        calls.push(etag ? `${name} ${etag}` : name);
        if (etag) return new Response(null, { status: 304 });
        if (calls.length === 1)
          expect(await qualification()).toMatchObject({ state: "running", role });
        return new Response(answer(name, national), { headers: { etag: `"${name}"` } });
      },
    },
    runSource: async (source, deps) => {
      result = await runSource(source, deps);
      return result;
    },
  });
  onTestFinished(() => job.stop());
  return {
    calls,
    job,
    async tick(seconds: number) {
      now = at(seconds);
      result = undefined;
      await job.trigger();
      return result as RunResult | undefined;
    },
  };
}

it("claims before the first send and qualifies compressed IRVE through a national-sized decode", async () => {
  const primary = await worker(feed, "primary", true);
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  expect(primary.calls).toEqual(["main", "status", "tariffs"]);
  const trial = await qualification();
  expect(trial?.state).toBe("qualified");
  expect(trial?.sample?.bytes).toBeLessThan(16 * 1024 * 1024);
  expect(
    await db.sql`SELECT 1 FROM conditions.feature WHERE source_id=${feed.id} AND tombstoned_at IS NULL`,
  ).toHaveLength(5);
}, 60_000);
