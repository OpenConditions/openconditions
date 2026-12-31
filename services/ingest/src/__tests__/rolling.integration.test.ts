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
        ...(role === "heavy" ? { OPENCONDITIONS_INGEST_WORKER_FEEDS: feed } : {}),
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

/** The roles that are held right now, and how often each changed hands. */
async function owners() {
  return [
    ...(await db.sql<{ role: string; incarnation: number }[]>`
      SELECT role, incarnation::int AS incarnation FROM conditions.ingest_role_lease
       WHERE released_at IS NULL AND expires_at > clock_timestamp() ORDER BY role`),
  ];
}

/** Which owner of its role ran each finished poll of the fixture feed, in order. */
async function polls() {
  return [
    ...(await db.sql<{ role: string; incarnation: number }[]>`
      SELECT role, incarnation::int AS incarnation FROM conditions.source_poll_attempt
       WHERE source = ${feed} AND outcome = 'failed' ORDER BY id`),
  ];
}
const pollers = async () => [...new Set((await polls()).map((p) => `${p.role} ${p.incarnation}`))];

/** Lets the lease of a process that is gone lapse now rather than in half a minute. */
const lapse = (role: string) =>
  db.sql`UPDATE conditions.ingest_role_lease
            SET expires_at = clock_timestamp() - interval '6 seconds' WHERE role = ${role}`;

async function metricsPort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return String(port);
}

it.each(["primary", "heavy"])(
  "serves the replacement %s before handing off its work",
  async (role) => {
    if (role === "heavy") await delegate();
    const first = launch(role);
    expect(await first.ready()).toMatchObject({ status: "ok" });
    await expect.poll(async () => (await polls()).length, { timeout: 5000 }).toBeGreaterThan(0);
    const before = await owners();
    expect(before).toEqual([{ role, incarnation: 1 }]);
    // Something of the first process that it leaves unfinished.
    const [left] = await db.sql<{ id: string }[]>`
      INSERT INTO conditions.source_poll_attempt
        (source, attempted_at, outcome, network_validated, scope, role, incarnation, approval_epoch, generation)
      SELECT source_id, now(), 'running', false, 'cell:left', ${role}, 1, epoch, generation
        FROM conditions.source_approval WHERE source_id = ${feed}
      RETURNING id`;
    const outcome = async () =>
      (await db.sql`SELECT outcome FROM conditions.source_poll_attempt WHERE id = ${left!.id}`)[0]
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
    expect(await owners()).toEqual(before);
    const polled = (await polls()).length;
    await expect
      .poll(async () => (await polls()).length, { timeout: 5000 })
      .toBeGreaterThan(polled);
    expect(await pollers()).toEqual([`${role} 1`]);
    expect(await outcome()).toBe("running");
    expect(next.log()).not.toContain("registered segment-speed refresh");

    first.child.kill("SIGTERM");
    expect(await first.exited).toBe(0);
    await expect.poll(async () => (await next.ready()).work, { timeout: 10000 }).toBe("active");
    expect(await owners()).toEqual([{ role, incarnation: 2 }]);
    expect(await outcome()).toBe("superseded");
    await expect.poll(pollers, { timeout: 5000 }).toEqual([`${role} 1`, `${role} 2`]);
    expect(await scrape()).toContain(`feed="${feed}"`);
    await expect
      .poll(scrape, { timeout: 5000 })
      .toMatch(/openconditions_feed_status_refresh_timestamp_seconds [1-9]/);
    if (role === "primary") expect(next.log()).toContain("registered segment-speed refresh");
    next.child.kill("SIGTERM");
    expect(await next.exited).toBe(0);
    expect(await owners()).toEqual([]);
  },
  45000,
);

it("keeps the active primary when a replacement fails validation, times out or is cancelled", async () => {
  const first = launch("primary");
  expect(await first.ready()).toMatchObject({ work: "active" });
  const before = await owners();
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
  expect(await owners()).toEqual(before);
  expect(await pollers()).toEqual(["primary 1"]);
  expect((await first.get("/feeds/status")).status).toBe(200);
}, 90000);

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

it("keeps the role over a lost connection, and stops once its lease lapsed", async () => {
  const first = launch("primary");
  await first.ready();
  const next = launch("primary");
  expect(await next.ready()).toMatchObject({ work: "standby" });
  const expiry = async () =>
    (
      await db.sql<{ at: Date }[]>`SELECT expires_at AS at FROM conditions.ingest_role_lease`
    )[0]!.at.getTime();
  const held = await expiry();
  await db.sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE application_name = 'openconditions-ingest-lease' AND datname = current_database()`;
  await expect.poll(expiry, { timeout: 12000 }).toBeGreaterThan(held + 6000);
  expect(await owners()).toEqual([{ role: "primary", incarnation: 1 }]);
  expect(await next.ready()).toMatchObject({ work: "standby" });

  await lapse("primary");
  await expect.poll(async () => (await next.ready()).work, { timeout: 10000 }).toBe("active");
  expect(await first.exited).toBe(1);
  expect(first.log()).toContain("the primary role is lost");
  expect(await owners()).toEqual([{ role: "primary", incarnation: 2 }]);
}, 60000);

it("preserves default health and refuses overlap until both processes opt in", async () => {
  const first = launch("primary", { OPENCONDITIONS_INGEST_HANDOVER_MS: undefined });
  expect(await first.ready()).toEqual({ status: "ok", service: "openconditions-ingest" });
  const replacement = launch("primary");
  expect(await replacement.exited).toBe(1);
  expect(replacement.log()).toContain("stop-first");
  expect(replacement.log()).not.toContain("Server listening");
  expect(await owners()).toEqual([{ role: "primary", incarnation: 1 }]);
});

it("leaves the role to lapse when a poll outlives the shutdown budget", async () => {
  await delegate();
  const first = launch("heavy", { STALL_POLL: "1" });
  await first.ready();
  await expect.poll(first.log, { timeout: 5000 }).toContain("fixture poll started");
  const next = launch("heavy");
  expect(await next.ready()).toMatchObject({ work: "standby" });
  first.child.kill("SIGTERM");
  expect(await first.exited).toBe(0);
  expect(await owners()).toEqual([{ role: "heavy", incarnation: 1 }]);
  expect(await next.ready()).toMatchObject({ work: "standby" });
  await lapse("heavy");
  await expect.poll(async () => (await next.ready()).work, { timeout: 10000 }).toBe("active");
  await expect.poll(pollers, { timeout: 5000 }).toEqual(["heavy 2"]);
}, 60000);

it("waits out the lease of a killed owner, handover or not", async () => {
  const first = launch("primary");
  await first.ready();
  first.child.kill("SIGKILL");
  await first.exited;
  const next = launch("primary", { OPENCONDITIONS_INGEST_HANDOVER_MS: undefined });
  await expect.poll(next.log, { timeout: 15000 }).toContain("waiting up to");
  expect(next.log()).not.toContain("Server listening");
  expect(await owners()).toEqual([{ role: "primary", incarnation: 1 }]);
  await lapse("primary");
  expect(await next.ready()).toMatchObject({ status: "ok" });
  expect(await owners()).toEqual([{ role: "primary", incarnation: 2 }]);
}, 60000);

it("asks no publisher for a cell, and refreshes source rows, only once it is promoted", async () => {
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
  const read = async () => {
    const response = await next.get(
      "/features?bbox=13.438,52.528,13.443,52.533&kind=fuel_station&source=de-tankerkoenig-fuel",
      { authorization: `Bearer ${token}` },
    );
    expect(response.status).toBe(200);
    const { coverage } = (await response.json()) as { coverage: { sources: object[] } };
    return coverage.sources[0];
  };
  const cells = async () =>
    (
      await db.sql`SELECT outcome FROM conditions.source_poll_attempt WHERE source='de-tankerkoenig-fuel'`
    ).map((r) => r["outcome"]);
  expect(await read()).toMatchObject({ complete: false, reason: "unavailable" });
  expect(await cells()).toEqual([]);
  expect(await credit()).toBe("old credit");
  first.child.kill("SIGTERM");
  await expect.poll(async () => (await next.ready()).work, { timeout: 10000 }).toBe("active");
  expect(await credit()).toBe("Fixture");
  expect(await read()).toMatchObject({ complete: false, reason: "deadline" });
  expect(await cells()).toEqual(["running"]);
}, 45000);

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
  expect(await owners()).toEqual([{ role: "primary", incarnation: 3 }]);
});

it("starts without a feed, answers and asks no publisher for anything", async () => {
  for (const [i, selection] of [undefined, " ", feed].entries()) {
    const idle = launch("primary", {
      OPENCONDITIONS_INGEST_FEEDS: selection,
      OPENCONDITIONS_INGEST_HANDOVER_MS: undefined,
    });
    expect(await idle.ready()).toMatchObject({ status: "ok" });
    expect(await owners()).toEqual([{ role: "primary", incarnation: i + 1 }]);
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
    expect(await owners()).toEqual([]);
  }
}, 45_000);

it("starts a worker only on what the primary approved for it", async () => {
  const early = launch("heavy", { OPENCONDITIONS_INGEST_HANDOVER_MS: undefined });
  expect(await early.exited).toBe(1);
  expect(early.log()).toContain("start the primary first");
  await delegate();
  const worker = launch("heavy", { OPENCONDITIONS_INGEST_HANDOVER_MS: undefined });
  expect(await worker.ready()).toMatchObject({ status: "ok" });
  // The refused start held the role for a moment, and gave it back.
  await expect.poll(pollers, { timeout: 5000 }).toEqual(["heavy 2"]);
  // The primary takes the feed back while the worker runs, which polls it no more.
  const stopFirst = { OPENCONDITIONS_INGEST_HANDOVER_MS: undefined };
  const primary = launch("primary", { ...stopFirst, OPENCONDITIONS_INGEST_WORKER_FEEDS: "" });
  expect(await primary.ready()).toMatchObject({ status: "ok" });
  await expect.poll(pollers, { timeout: 5000 }).toEqual(["heavy 2", "primary 1"]);
  const since = (await polls()).findIndex((p) => p.role === "primary");
  await expect
    .poll(async () => (await polls()).length, { timeout: 5000 })
    .toBeGreaterThan(since + 2);
  expect((await polls()).slice(since).every((p) => p.role === "primary")).toBe(true);
  primary.child.kill("SIGTERM");
  expect(await primary.exited).toBe(0);
  // Dropped altogether, nobody polls it; the worker itself goes on running.
  const none = launch("primary", { ...stopFirst, OPENCONDITIONS_INGEST_FEEDS: "" });
  expect(await none.ready()).toMatchObject({ status: "ok" });
  const dropped = (await polls()).length;
  await new Promise((resolve) => setTimeout(resolve, 2500));
  expect(await polls()).toHaveLength(dropped);
  expect(worker.child.exitCode).toBeNull();
}, 45_000);
