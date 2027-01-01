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
import { readAs, readBy, scheduleKey } from "../acquisition/execution.js";
import { type PermittedFeed, permitAcquisition } from "../acquisition/permit.js";
import { readPollCosts } from "../capacity/measured.js";
import { recurringCosts } from "../capacity/recurring.js";
import { qualifications } from "../capacity/telemetry.js";
import { FeedJob, type FeedMemory } from "../feed-job.js";
import { FeedStatusStore } from "../feed-status.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { type RunResult, runSource } from "../pipeline/run.js";
import { approveFeed, testAuthority } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { testStorage } from "./helpers/storage.js";

const feed = repoFeed("fr-irve-charging");
const start = Date.now() - 23 * 3600_000;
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

function answer(role: string, national: boolean, now: string) {
  const part = role === "main" ? "static" : role === "tariffs" ? "tariffs" : "dynamic";
  const csv = readFileSync(
    new URL(
      `../../../../packages/charging/src/__tests__/fixtures/irve-${part}.csv`,
      import.meta.url,
    ),
    "utf8",
  );
  if (role === "status") {
    const observed = new Date(Date.parse(now) - 60_000).toISOString();
    return Buffer.from(csv.replace(/2026-10-0[^,]+/g, observed));
  }
  if (!national) return Buffer.from(csv);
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

async function worker(
  src: PermittedFeed,
  role: IngestRole,
  options: {
    national?: boolean;
    failTariffs?: boolean;
    memory?: FeedMemory;
    fetchState?: ReturnType<typeof createFetchState>;
  } = {},
) {
  const { sql } = db;
  const calls: string[] = [];
  const states: (string | undefined)[] = [];
  const fetchState = options.fetchState ?? createFetchState();
  let now = at(0);
  let result: RunResult | undefined;
  await approveFeed(sql, src, role);
  const job = new FeedJob(
    src,
    {
      sql,
      statusStore: new FeedStatusStore(),
      deps: {
        sql,
        authority: await testAuthority(sql, role),
        storage: await testStorage(sql, role),
        fetchState,
        now: () => now,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: (async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const [name] = Object.entries(src.endpoints).find(([, e]) => e.url === url)!;
          const etag = new Headers(init?.headers).get("if-none-match");
          calls.push(etag ? `${name} ${etag}` : name);
          states.push((await qualification())?.state);
          if (options.failTariffs && name === "tariffs") return new Response(null, { status: 404 });
          if (etag) return new Response(null, { status: 304 });
          return new Response(answer(name, !!options.national, now), {
            headers: { etag: `"${name}"` },
          });
        }) as typeof fetch,
      },
      runSource: async (source, deps) => {
        result = await runSource(source, deps);
        return result;
      },
    },
    options.memory,
  );
  onTestFinished(() => job.stop());
  return {
    calls,
    states,
    fetchState,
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
  const primary = await worker(feed, "primary", { national: true });
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  expect(primary.calls).toEqual(["main", "status", "tariffs"]);
  expect(primary.states).toEqual(["running", "running", "running"]);
  const trial = await qualification();
  expect(trial?.state).toBe("qualified");
  expect(trial?.sample?.bytes).toBeLessThan(16 * 1024 * 1024);
  expect(
    await db.sql`SELECT 1 FROM conditions.feature WHERE source_id=${feed.id} AND tombstoned_at IS NULL`,
  ).toHaveLength(5);
}, 60_000);

it.each([900, 1800])(
  "keeps daily IRVE validators and transfer peaks after a %i second status edit",
  async (status) => {
    const primary = await worker(feed, "primary");
    expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
    const cold = (await qualification())!.sample!;
    expect(cold.transfers.byRole["main"]!.bytes).toBeGreaterThan(0);
    expect(cold.transfers.byRole["tariffs"]!.bytes).toBeGreaterThan(0);
    const edited = permitAcquisition(
      withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status } }),
    );
    await approveFeed(db.sql, edited);
    primary.job.adopt(edited);
    expect(await primary.tick(600)).toMatchObject({ notDue: true });
    expect(await primary.tick(status)).toMatchObject({ outcome: "validated_unchanged" });
    expect(primary.calls).toEqual(["main", "status", "tariffs", 'status "status"']);
    expect(primary.states.at(-1)).toBe("qualified");
    // Recreate the job with the accepted answers and validators still available.
    const next = await worker(edited, "primary", {
      memory: primary.job.retire("rescheduled"),
      fetchState: primary.fetchState,
    });
    expect(await next.tick(86_400)).toMatchObject({ outcome: "validated_unchanged" });
    expect(next.calls).toEqual(['main "main"', 'status "status"', 'tariffs "tariffs"']);
    expect(await qualification()).toMatchObject({
      state: "qualified",
      schedule: scheduleKey(edited),
      sample: { cadenceSec: status, coldBytes: cold.coldBytes, transfers: cold.transfers },
    });
  },
  60_000,
);

it("claims a new reader trial and measures a complete re-decode of unchanged held answers", async () => {
  const primary = await worker(feed, "primary");
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  const cold = (await qualification())!.sample!;
  const replacement = permitAcquisition(readBy(feed, "replacement"));
  await approveFeed(db.sql, replacement);
  primary.job.adopt(replacement);
  expect(await primary.tick(600)).toMatchObject({ outcome: "changed" });
  expect(primary.calls.slice(3)).toEqual(['status "status"']);
  expect(primary.states.at(-1)).toBe("running");
  expect(await qualification()).toMatchObject({
    state: "qualified",
    generation: 2,
    sample: { coldBytes: cold.coldBytes, transfers: cold.transfers },
  });
}, 60_000);

it("waits through a cold worker move and restart, then qualifies without another approval", async () => {
  const primary = await worker(feed, "primary");
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  primary.job.retire("delegated");
  const before = await qualification();
  const moved = await worker(feed, "heavy");
  expect(await moved.tick(600)).toMatchObject({
    outcome: "held",
    error: expect.stringMatching(/main: no retained answer/),
  });
  expect(moved.calls).toEqual([]);
  expect(await qualification()).toEqual(before);
  moved.job.stop();

  const restarted = await worker(feed, "heavy");
  for (const seconds of [3600, 23 * 3600]) {
    expect(await restarted.tick(seconds)).toMatchObject({ outcome: "held" });
    expect(restarted.calls).toEqual([]);
    expect(await qualification()).toEqual(before);
  }
  expect(await restarted.tick(86_400)).toMatchObject({ outcome: "changed" });
  expect(restarted.calls).toEqual(["main", "status", "tariffs"]);
  expect(await qualification()).toMatchObject({ state: "qualified", role: "heavy" });
  expect(await restarted.tick(87_000)).toMatchObject({ outcome: "validated_unchanged" });
  expect(restarted.calls.slice(3)).toEqual(['status "status"']);
}, 60_000);

it("keeps daily IRVE costs across a reviewed status move, but sends all inputs for another account", async () => {
  const { sql } = db;
  const first = await worker(feed, "primary");
  expect(await first.tick(0)).toMatchObject({ outcome: "changed" });
  const cold = (await qualification())!.sample!;
  const main = cold.transfers.byRole["main"]!;
  const tariffs = cold.transfers.byRole["tariffs"]!;
  const status = { ...feed.endpoints["status"]!, url: "https://example.org/irve-status" };
  const moved = { ...feed, endpoints: { ...feed.endpoints, status } };
  // Reflect the approval epoch change as well as the new execution.
  await sql`UPDATE conditions.source_approval SET epoch=epoch+1 WHERE source_id=${feed.id}`;
  const next = await worker(moved, "primary", {
    memory: first.job.retire("status moved"),
    fetchState: first.fetchState,
  });
  expect(await next.tick(600)).toMatchObject({ outcome: "changed" });
  expect(next.calls).toEqual(["status"]);
  expect(next.states).toEqual(["running"]);
  const replaced = (await qualification())!.sample!;
  expect(replaced.transfers.byRole).toMatchObject({ main, tariffs });
  expect(replaced.transfers.byRole["status"]!.key).not.toBe(cold.transfers.byRole["status"]!.key);
  expect(replaced.coldBytes).toBe(replaced.transfers.byRole["status"]!.bytes);

  await sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  expect(await next.tick(86_400)).toMatchObject({ outcome: "validated_unchanged" });
  expect(next.calls.slice(1)).toEqual(['main "main"', 'status "status"', 'tariffs "tariffs"']);
  const history = (await readPollCosts(sql, [feed.id])).get(feed.id)!;
  expect(history.receivedBytes?.high).toBe(0);
  const updated = (await qualification())!.sample!;
  const costs = recurringCosts(moved.cadenceSec, history, updated, scheduleKey(moved));
  expect(costs.downloads?.high).toBe(main.bytes + tariffs.bytes + 144 * replaced.coldBytes);
  expect(costs.requests?.high).toBe(146);

  const other = await worker(permitAcquisition(readAs(moved, { publisher: 2 })), "primary", {
    memory: next.job.retire("account changed"),
    fetchState: next.fetchState,
  });
  expect(await other.tick(87_000)).toMatchObject({ outcome: "changed" });
  expect(other.calls).toEqual(["main", "status", "tariffs"]);
  const refreshed = (await qualification())!.sample!;
  for (const [name, part] of Object.entries(updated.transfers.byRole))
    expect(refreshed.transfers.byRole[name]!.key).not.toBe(part.key);
}, 60_000);

it("keeps the moved trial until the optional tariff file is due, even across a restart", async () => {
  const day = 86_400;
  const slower = permitAcquisition(
    withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { tariffs: 2 * day } }),
  );
  const primary = await worker(slower, "primary");
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  primary.job.retire("delegated");
  const claim = () =>
    db.sql`SELECT * FROM conditions.storage_qualification WHERE source_id=${feed.id}`;
  const before = await claim();
  const moved = await worker(slower, "heavy");
  expect(await moved.tick(day)).toMatchObject({
    outcome: "held",
    error: expect.stringMatching(/tariffs: no retained answer/),
  });
  expect(moved.calls).toEqual([]);
  expect(moved.job.waitsForRoom).toBe(false);
  expect(await claim()).toEqual(before);
  moved.job.stop();

  const restarted = await worker(slower, "heavy");
  expect(await restarted.tick(2 * day - 600)).toMatchObject({ outcome: "held" });
  expect(restarted.calls).toEqual([]);
  expect(await claim()).toEqual(before);
  expect(await restarted.tick(2 * day)).toMatchObject({ outcome: "changed" });
  expect(restarted.calls).toEqual(["main", "status", "tariffs"]);
  expect(restarted.states).toEqual(["running", "running", "running"]);
  expect(await qualification()).toMatchObject({ state: "qualified", role: "heavy", generation: 2 });
  expect(
    await db.sql`SELECT 1 FROM conditions.offer WHERE source_id=${feed.id} AND tombstoned_at IS NULL`,
  ).toHaveLength(1);
  expect(await restarted.tick(2 * day + 600)).toMatchObject({ outcome: "validated_unchanged" });
  expect(restarted.calls.slice(3)).toEqual(['status "status"']);
}, 60_000);

it("keeps polling status when a qualified worker loses the optional tariff file", async () => {
  const primary = await worker(feed, "primary");
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  primary.job.retire("restart");
  const restarted = await worker(feed, "primary", { failTariffs: true });
  expect(await restarted.tick(86_400)).toMatchObject({ outcome: "changed" });
  expect(restarted.calls).toEqual(["main", "status", "tariffs"]);
  expect(await restarted.tick(87_000)).toMatchObject({ outcome: "validated_unchanged" });
  expect(restarted.calls.slice(3)).toEqual(['status "status"']);
  expect(await qualification()).toMatchObject({ state: "qualified", generation: 1 });
}, 60_000);
