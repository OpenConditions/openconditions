import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commitAcquisition } from "../acquisition/approvals.js";
import { requiredReview } from "../acquisition/plan.js";
import { readSelection, reviewableFeeds } from "../acquisition/selection.js";
import { loadIngestCatalog } from "../domains.js";
import { openPollAttempt } from "../pipeline/source-status.js";

let db: TestDatabase;
let dir: string;
const children: { child: ChildProcess; exited: Promise<unknown> }[] = [];
const feed = "fr-rollout-fuel";
const instance = "roll.example.org";

/** The entries that approve `ids` on a database that never approved them. */
async function reviewed(...ids: string[]) {
  const catalog = await loadIngestCatalog({ OPENCONDITIONS_FEEDS_DIR: join(dir, "feeds") });
  const feeds = reviewableFeeds(catalog, instance);
  return ids
    .map((id) => `${id}@${requiredReview(undefined, feeds.get(id)!.fingerprint)}`)
    .join(",");
}
let entry: string;

/** What the primary commits before a worker of the fixture feed may start. */
async function delegate() {
  const catalog = await loadIngestCatalog({ OPENCONDITIONS_FEEDS_DIR: join(dir, "feeds") });
  const env = { OPENCONDITIONS_INGEST_FEEDS: entry, OPENCONDITIONS_INGEST_WORKER_FEEDS: feed };
  await commitAcquisition(db.sql, readSelection(catalog, instance, env));
}

beforeEach(async () => {
  db = await createTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "oc-rolling-"));
  // Each process gets a single writer. Record which session opened every
  // poll, including ticks while both listeners are up.
  await db.sql`ALTER TABLE conditions.source_poll_attempt ADD COLUMN writer int DEFAULT pg_backend_pid()`;
  // Keep the real scheduler and poll pipeline but fail fixture DNS locally.
  await writeFile(
    join(dir, "dns.mjs"),
    `
    import dns from "node:dns/promises";
    import { syncBuiltinESMExports } from "node:module";
    const lookup = dns.lookup;
    dns.lookup = async (host, opts) => {
      if (host === "creativecommons.tankerkoenig.de") {
        await new Promise(resolve => setTimeout(resolve, 30000));
        return [];
      }
      if (host === "overpass-api.de") return [];
      if (host !== "rollout.invalid") return lookup(host, opts);
      if (process.env.STALL_POLL) {
        process.stdout.write("fixture poll started");
        await new Promise(resolve => setTimeout(resolve, 30000));
      }
      return [];
    };
    syncBuiltinESMExports();
  `,
  );
  await mkdir(join(dir, "feeds", "fuel"), { recursive: true });
  await writeFile(
    join(dir, "feeds", "fuel", "fr.jsonc"),
    JSON.stringify({
      $schema: "../schema/fuel.schema.json",
      feeds: [
        {
          operator: "rollout",
          product: "fuel",
          name: "Rollout fixture",
          tier: "authoritative",
          format: "prix-carburants",
          freshnessWindowSec: 60,
          endpoints: { main: { url: "https://rollout.invalid/fixture", cadenceSec: 1 } },
          homepage: "https://example.org/",
          privacyUrl: "https://example.org/privacy",
          license: "CC0-1.0",
          attribution: "Fixture",
          licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
          terms: {
            url: "https://example.org/",
            reviewedAt: "2026-10-29",
            note: "Synthetic fixture",
          },
        },
      ],
    }),
  );
  entry = await reviewed(feed);
});

afterEach(async () => {
  for (const { child, exited } of children.splice(0)) {
    child.kill("SIGKILL");
    await exited;
  }
  await db?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function launch(role: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(
    process.execPath,
    ["--import", join(dir, "dns.mjs"), resolve(import.meta.dirname, "../../dist/index.js")],
    {
      cwd: dir,
      env: {
        HOST: "127.0.0.1",
        PORT: "0",
        DATABASE_URL: db.url,
        OPENCONDITIONS_DB_WRITER_MAX: "1",
        OPENCONDITIONS_FEEDS_DIR: join(dir, "feeds"),
        OPENCONDITIONS_INSTANCE_ID: instance,
        OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
        OPENCONDITIONS_INGEST_ROLE: role,
        OPENCONDITIONS_INGEST_FEEDS: entry,
        ...(role === "feeds" ? { OPENCONDITIONS_INGEST_WORKER_FEEDS: feed } : {}),
        OPENCONDITIONS_INGEST_HANDOVER_MS: "60000",
        ...env,
      },
    },
  );
  const exited = once(child, "close").then(([code]) => code);
  let log = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      log += chunk;
    });
  }
  const url = () => log.match(/Server listening at (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  async function get(path: string, headers?: Record<string, string>) {
    const base = url();
    if (!base) throw new Error(log);
    return fetch(base + path, { headers: headers ?? {}, signal: AbortSignal.timeout(10000) });
  }
  async function ready() {
    await expect.poll(() => !!url() || child.exitCode !== null, { timeout: 15000 }).toBe(true);
    return (await get("/status")).json() as Promise<{ work?: string; status: string }>;
  }
  const proc = { child, exited, get, ready, log: () => log };
  children.push(proc);
  return proc;
}

async function claims() {
  return db.sql`
    SELECT pid, count(*)::int AS locks FROM pg_locks
    WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND locktype = 'advisory' AND granted AND objsubid = 2 AND
      ((classid = hashtext('openconditions')::oid AND objid = hashtext('ingest-primary')::oid)
       OR (classid = hashtext('openconditions-feed')::oid AND objid = hashtext(${feed})::oid))
    GROUP BY pid`;
}

async function pollWriters() {
  const rows = await db.sql<{ writer: number }[]>`SELECT writer FROM conditions.source_poll_attempt
    WHERE source = ${feed} AND outcome = 'failed' AND error NOT LIKE 'abandoned:%' ORDER BY id`;
  return rows.map((r) => r.writer);
}

async function metricsPort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return String(port);
}

it.each(["primary", "feeds"])(
  "serves the replacement %s before handing off its work",
  async (role) => {
    if (role === "feeds") await delegate();
    const first = launch(role);
    expect(await first.ready()).toMatchObject({ status: "ok" });
    await expect
      .poll(async () => (await pollWriters()).length, { timeout: 5000 })
      .toBeGreaterThan(0);
    const owners = await claims();
    expect([...owners]).toEqual([{ pid: expect.any(Number), locks: role === "primary" ? 2 : 1 }]);
    const attempt = await openPollAttempt(db.sql, feed, new Date().toISOString());
    const outcome = async () =>
      (await db.sql`SELECT outcome FROM conditions.source_poll_attempt WHERE id = ${attempt}`)[0]
        ?.outcome;
    const port = await metricsPort();
    const next = launch(role, { OPENCONDITIONS_METRICS_PORT: port });
    const scrape = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/metrics`, {
        signal: AbortSignal.timeout(5000),
      });
      expect(res.status).toBe(200);
      return res.text();
    };
    expect(await next.ready()).toMatchObject({ status: "ok", work: "standby" });
    const standby = await scrape();
    expect(standby).not.toContain(`feed="${feed}"`);
    expect(standby).toContain("openconditions_feed_status_refresh_timestamp_seconds 0");
    const response = await next.get("/feeds/status");
    if (role === "primary") {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        feeds: expect.arrayContaining([
          expect.objectContaining({ id: feed, lastAttemptAt: expect.any(String) }),
        ]),
      });
    } else {
      expect(response.status).toBe(404);
    }
    expect(await claims()).toEqual(owners);
    const before = await pollWriters();
    await expect
      .poll(async () => (await pollWriters()).length, { timeout: 5000 })
      .toBeGreaterThan(before.length);
    expect(new Set(await pollWriters()).size).toBe(1);
    expect(await outcome()).toBe("running");
    expect(next.log()).not.toContain("registered segment-speed refresh");

    first.child.kill("SIGTERM");
    expect(await first.exited).toBe(0);
    await expect.poll(async () => (await next.ready()).work, { timeout: 10000 }).toBe("active");
    const after = await claims();
    expect([...after]).toEqual([{ pid: expect.any(Number), locks: role === "primary" ? 2 : 1 }]);
    expect(after[0]?.pid).not.toBe(owners[0]?.pid);
    expect(await outcome()).toBe("failed");
    await expect.poll(async () => new Set(await pollWriters()).size, { timeout: 5000 }).toBe(2);
    expect(await scrape()).toContain(`feed="${feed}"`);
    await expect
      .poll(scrape, { timeout: 5000 })
      .toMatch(/openconditions_feed_status_refresh_timestamp_seconds [1-9]/);
    if (role === "primary") expect(next.log()).toContain("registered segment-speed refresh");
    next.child.kill("SIGTERM");
    expect(await next.exited).toBe(0);
    // Process exit precedes the server observing its socket close.
    await expect.poll(claims, { timeout: 5000 }).toHaveLength(0);
  },
  45000,
);

it("keeps the active primary when a replacement fails validation, times out or is cancelled", async () => {
  const first = launch("primary");
  expect(await first.ready()).toMatchObject({ work: "active" });
  const owners = await claims();
  for (const change of [
    { OPENCONDITIONS_INGEST_HANDOVER_MS: "10s" },
    { OPENCONDITIONS_DB_WRITE_BATCH_SIZE: "0" },
    { OPENCONDITIONS_INGEST_HANDOVER_MS: "" },
    { OPENCONDITIONS_INGEST_FEEDS: `${entry},nl-ndw-flow` },
    { OPENCONDITIONS_INGEST_FEEDS: feed },
    { OPENCONDITIONS_INGEST_FEEDS: `${entry},${await reviewed("osm-fuel")}` },
    { OPENCONDITIONS_INGEST_WORKER_FEEDS: feed },
    { OPENCONDITIONS_OSM_MAXSPEED_FALLBACK: "true" },
    { OPENCONDITIONS_SECRETS_KEY: "ab".repeat(32) },
    { OPENCONDITIONS_INSTANCE_ID: "other.example.org" },
    { ARCHIVE_CRON: "invalid" },
  ]) {
    const bad = launch("primary", change);
    expect(await bad.exited).toBe(1);
    expect(bad.log()).not.toContain("Server listening");
  }
  const file = join(dir, "feeds", "fuel", "fr.jsonc");
  const original = await readFile(file, "utf8");
  await writeFile(file, original.replace("Rollout fixture", "Changed catalogue"));
  const changed = launch("primary");
  expect(await changed.exited).toBe(1);
  expect(changed.log()).toContain("catalogue");
  expect(changed.log()).toContain("stop-first");
  await writeFile(file, original);

  const timed = launch("primary", { OPENCONDITIONS_INGEST_HANDOVER_MS: "1500" });
  expect(await timed.ready()).toMatchObject({ work: "standby" });
  expect(await timed.exited).toBe(1);
  expect(timed.log()).toContain("timed out");
  const waiting = launch("primary");
  expect(await waiting.ready()).toMatchObject({ work: "standby" });
  const extra = launch("primary");
  expect(await extra.exited).toBe(1);
  expect(extra.log()).toContain("already waiting");
  waiting.child.kill("SIGTERM");
  expect(await waiting.exited).toBe(0);
  expect(await claims()).toEqual(owners);
  expect(new Set(await pollWriters()).size).toBe(1);
  expect((await first.get("/feeds/status")).status).toBe(200);
}, 60000);

it("refuses a schema mismatch without applying migrations", async () => {
  const [last] = await db.sql`DELETE FROM conditions.__drizzle_migrations
    WHERE created_at = (SELECT max(created_at) FROM conditions.__drizzle_migrations)
    RETURNING created_at`;
  const bad = launch("primary");
  expect(await bad.exited).toBe(1);
  expect(bad.log()).toContain("rolling ingest requires schema");
  expect(bad.log()).not.toContain("Server listening");
  expect(
    await db.sql`SELECT 1 FROM conditions.__drizzle_migrations WHERE created_at = ${last?.created_at}`,
  ).toHaveLength(0);
});

it("stops a disconnected owner and allows its standby to recover", async () => {
  const first = launch("primary");
  await first.ready();
  const next = launch("primary");
  expect(await next.ready()).toMatchObject({ work: "standby" });
  const [owner] = await claims();
  await db.sql`SELECT pg_terminate_backend(${owner?.pid})`;
  expect(await first.exited).toBe(1);
  expect(first.log()).toContain("claims connection");
  await expect.poll(async () => (await next.ready()).work, { timeout: 10000 }).toBe("active");
  expect(await claims()).toHaveLength(1);
});

it("preserves default health and refuses overlap until both processes opt in", async () => {
  const first = launch("primary", { OPENCONDITIONS_INGEST_HANDOVER_MS: undefined });
  expect(await first.ready()).toEqual({ status: "ok", service: "openconditions-ingest" });
  const replacement = launch("primary");
  expect(await replacement.exited).toBe(1);
  expect(replacement.log()).toContain("stop-first");
  expect(replacement.log()).not.toContain("Server listening");
  expect(await claims()).toHaveLength(1);
});

it("ends a poll that outlives the shutdown budget before yielding its claims", async () => {
  await delegate();
  const first = launch("feeds", { STALL_POLL: "1" });
  await first.ready();
  await expect.poll(first.log, { timeout: 5000 }).toContain("fixture poll started");
  const next = launch("feeds");
  expect(await next.ready()).toMatchObject({ work: "standby" });
  first.child.kill("SIGTERM");
  await expect.poll(async () => (await next.ready()).work, { timeout: 15000 }).toBe("active");
  await expect.poll(() => first.child.exitCode, { timeout: 1500 }).toBe(0);
  await expect.poll(async () => (await pollWriters()).length, { timeout: 5000 }).toBeGreaterThan(0);
});

it("waits for the last feed lock even if the owner marker has already gone", async () => {
  const first = launch("primary");
  await first.ready();
  const next = launch("primary");
  expect(await next.ready()).toMatchObject({ work: "standby" });
  // Queue a lock ahead of the standby, separating the marker release
  // from the feed becoming available without relying on backend timing.
  const finalLock = await db.sql.reserve();
  try {
    const held =
      finalLock`SELECT pg_advisory_lock(hashtext('openconditions-feed'),hashtext(${feed}))`.execute();
    await expect
      .poll(
        async () =>
          (
            await db.sql`SELECT 1 FROM pg_locks WHERE NOT granted AND locktype = 'advisory'
      AND database = (SELECT oid FROM pg_database WHERE datname=current_database())`
          ).length,
      )
      .toBe(1);
    first.child.kill("SIGTERM");
    await held;
    await expect.poll(async () => (await claims()).length, { timeout: 5000 }).toBe(2);
    expect(await next.ready()).toMatchObject({ work: "standby" });
  } finally {
    await finalLock`SELECT pg_advisory_unlock_all()`;
    finalLock.release();
  }
  await expect.poll(async () => (await next.ready()).work, { timeout: 5000 }).toBe("active");
});

it("waits for a killed owner's database statement before starting its jobs", async () => {
  await delegate();
  const block = await db.sql.reserve();
  await block`SELECT pg_advisory_lock(753159)`;
  try {
    await db.sql`CREATE FUNCTION conditions.stall_poll() RETURNS trigger LANGUAGE plpgsql
      SET client_connection_check_interval = 0 AS $$
      BEGIN PERFORM pg_advisory_xact_lock(753159); RETURN NEW; END $$`;
    await db.sql`CREATE TRIGGER stall BEFORE INSERT ON conditions.source_poll_attempt
      FOR EACH ROW EXECUTE FUNCTION conditions.stall_poll()`;
    const first = launch("feeds");
    await first.ready();
    const waiting = async () =>
      (
        await db.sql`SELECT pid FROM pg_locks WHERE NOT granted AND objid = 753159
      AND database = (SELECT oid FROM pg_database WHERE datname=current_database())`
      ).length;
    await expect.poll(waiting, { timeout: 5000 }).toBe(1);
    const next = launch("feeds");
    expect(await next.ready()).toMatchObject({ work: "standby" });
    const [old] = await claims();
    first.child.kill("SIGKILL");
    await first.exited;
    await expect
      .poll(async () => (await claims()).some((row) => row.pid !== old?.pid), { timeout: 5000 })
      .toBe(true);
    expect(await waiting()).toBe(1);
    expect(await next.ready()).toMatchObject({ work: "standby" });
    await block`SELECT pg_advisory_unlock_all()`;
    await expect.poll(async () => (await next.ready()).work, { timeout: 5000 }).toBe("active");
  } finally {
    await block`SELECT pg_advisory_unlock_all()`;
    block.release();
  }
});

it("preserves live standby cell fetches and refreshes source rows only on promotion", async () => {
  const token = "rollout-test-operator-token-0123456789";
  const config = {
    OPENCONDITIONS_OPERATOR_TOKEN: token,
    DE_TANKERKOENIG_FUEL_API_KEY: "fixture",
    OPENCONDITIONS_INGEST_FEEDS: `${entry},${await reviewed("de-tankerkoenig-fuel")}`,
  };
  const first = launch("primary", config);
  await first.ready();
  await db.sql`UPDATE conditions.source SET attribution='old credit' WHERE id = ${feed}`;
  const credit = async () =>
    (await db.sql`SELECT attribution FROM conditions.source WHERE id=${feed}`)[0]?.attribution;
  const next = launch("primary", config);
  expect(await next.ready()).toMatchObject({ work: "standby" });
  const response = await next.get(
    "/features?bbox=13.438,52.528,13.443,52.533&kind=fuel_station&source=de-tankerkoenig-fuel",
    { authorization: `Bearer ${token}` },
  );
  expect(response.status).toBe(200);
  const cell = async () =>
    (
      await db.sql`SELECT outcome FROM conditions.source_poll_attempt WHERE source='de-tankerkoenig-fuel' ORDER BY id DESC LIMIT 1`
    )[0]?.outcome;
  await expect.poll(cell, { timeout: 5000 }).toBe("running");
  expect(await credit()).toBe("old credit");
  first.child.kill("SIGTERM");
  await expect.poll(async () => (await next.ready()).work, { timeout: 10000 }).toBe("active");
  expect(await cell()).toBe("running");
  expect(await credit()).toBe("Fixture");
});

it("refuses rolling mode if the database overrides pool identification", async () => {
  const url = new URL(db.url);
  url.searchParams.set("application_name", "deployment");
  const bad = launch("primary", { DATABASE_URL: url.href });
  await expect
    .poll(() => bad.child.exitCode !== null || bad.log().includes("Server listening"), {
      timeout: 15000,
    })
    .toBe(true);
  expect(bad.log()).toContain("application_name");
  expect(bad.log()).not.toContain("Server listening");
  expect(await bad.exited).toBe(1);
});

it("releases ownership after failed promotion so a fresh process can recover", async () => {
  const first = launch("primary");
  await first.ready();
  const next = launch("primary");
  expect(await next.ready()).toMatchObject({ work: "standby" });
  await db.sql`CREATE FUNCTION conditions.reject_sync() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'fixture refused sync'; END $$`;
  await db.sql`CREATE TRIGGER reject_sync BEFORE UPDATE ON conditions.source
    FOR EACH ROW EXECUTE FUNCTION conditions.reject_sync()`;
  first.child.kill("SIGTERM");
  expect(await first.exited).toBe(0);
  expect(await next.exited).toBe(1);
  expect(next.log()).toContain("fixture refused sync");
  expect(next.log()).not.toContain("registered segment-speed refresh");
  await db.sql`DROP TRIGGER reject_sync ON conditions.source`;
  const recovery = launch("primary");
  expect(await recovery.ready()).toMatchObject({ work: "active" });
  expect(await claims()).toHaveLength(1);
});

it("starts without a feed, answers and asks no publisher for anything", async () => {
  for (const selection of [undefined, " ", feed]) {
    const idle = launch("primary", {
      OPENCONDITIONS_INGEST_FEEDS: selection,
      OPENCONDITIONS_INGEST_HANDOVER_MS: undefined,
    });
    expect(await idle.ready()).toMatchObject({ status: "ok" });
    // It is the primary, and claims no feed.
    expect([...(await claims())]).toEqual([{ pid: expect.any(Number), locks: 1 }]);
    const { feeds } = (await (await idle.get("/feeds/status")).json()) as {
      feeds: { id: string; acquisition: string }[];
    };
    expect(feeds.find((f) => f.id === feed)?.acquisition).toBe(
      selection === feed ? "review_required" : "not_selected",
    );
    expect(feeds.some((f) => f.acquisition === "approved")).toBe(false);
    expect(await db.sql`SELECT 1 FROM conditions.source_poll_attempt`).toHaveLength(0);
    expect(idle.log()).toContain("asks no publisher for data");
    idle.child.kill("SIGTERM");
    expect(await idle.exited).toBe(0);
    await expect.poll(claims, { timeout: 5000 }).toHaveLength(0);
  }
}, 45_000);

it("starts a worker only on what the primary approved for it", async () => {
  const early = launch("feeds", { OPENCONDITIONS_INGEST_HANDOVER_MS: undefined });
  expect(await early.exited).toBe(1);
  expect(early.log()).toContain("start the primary first");
  await delegate();
  const worker = launch("feeds", { OPENCONDITIONS_INGEST_HANDOVER_MS: undefined });
  expect(await worker.ready()).toMatchObject({ status: "ok" });
  await expect.poll(async () => (await pollWriters()).length, { timeout: 5000 }).toBeGreaterThan(0);
  // The primary cannot take the feed back, or end its approval, under it.
  for (const change of [
    { OPENCONDITIONS_INGEST_WORKER_FEEDS: "" },
    { OPENCONDITIONS_INGEST_FEEDS: "" },
  ]) {
    const primary = launch("primary", { ...change, OPENCONDITIONS_INGEST_HANDOVER_MS: undefined });
    expect(await primary.exited).toBe(1);
    expect(primary.log()).toMatch(/another ingest process (still )?polls fr-rollout-fuel/);
  }
}, 45_000);
