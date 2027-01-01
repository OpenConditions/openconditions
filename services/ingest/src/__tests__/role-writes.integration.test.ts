import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreLog, SecretsKey } from "@openconditions/core/server";
import { syncSources } from "@openconditions/storage";
import {
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { FeedStatusStore } from "../feed-status.js";
import { startRecordJobs } from "../record-jobs.js";
import { cleanUpAfterPolicyChange } from "../restriction-cleanup.js";
import { startScheduler } from "../scheduler.js";
import type { BackgroundJob } from "../shutdown.js";
import { testAuthority } from "./helpers/authority.js";
import { testPlan } from "./helpers/catalog.js";
import { seedSpeedHour } from "./helpers/flow-series.js";
import { registry, situationDraft, writeSituations } from "./helpers/situations.js";

/** The jobs as they are registered, run when the suite says so. */
const { jobs } = vi.hoisted(() => ({ jobs: new Map<string, () => unknown>() }));
vi.mock("croner", () => ({
  Cron: class {
    constructor(expression: string, _options: unknown, run?: () => unknown) {
      if (run) jobs.set(`${jobs.size} ${expression}`, run);
    }
    stop() {}
  },
}));

const INSTANCE = "test.example.org";
const EVENTS = "xx-role-events";
const FLOW = "xx-role-flow";

let db: TestDatabase;
let dir: string;
/** Both pools of the role's jobs, neither of which writes outside a transaction. */
let pools: postgres.Sql[];
beforeAll(async () => {
  db = await createTestDatabase();
  dir = await mkdtemp(join(tmpdir(), "oc-role-"));
  pools = [1, 2].map(() =>
    postgres(db.url, {
      max: 2,
      onnotice: () => {},
      connection: { default_transaction_read_only: true },
    }),
  );
  vi.stubEnv("OPENCONDITIONS_RAW_DIR", dir);
  vi.stubEnv("OPENCONDITIONS_ARCHIVE_DIR", dir);
  vi.stubEnv("TRAVEL_TIME_ROUTING", "true");
  // Run the graph transaction without requesting any extracts or Overpass data.
  vi.stubEnv("SEGMENT_REBUILD_CRON", undefined);
  vi.stubEnv("SEGMENT_REGIONS", "[]");
}, 120_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await Promise.all(pools.map((pool) => pool.end()));
  await rm(dir, { recursive: true });
  await db?.close();
}, 30_000);

const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Something to do for every job that clears up, derives or repairs. */
async function work() {
  const { sql } = db;
  await syncSources(sql, [
    {
      id: EVENTS,
      domain: "roads",
      format: "datex2",
      product: "events",
      tier: "authoritative",
      operator: "x",
      license: "CC0-1.0",
      attribution: "x",
      restricted: false,
      cadenceSec: 60,
      freshnessWindowSec: 600,
    },
  ]);
  await writeSituations(sql, EVENTS, [situationDraft("old", {}, EVENTS)], ago(20 * DAY));
  await writeSituations(sql, EVENTS, [], ago(19 * DAY));
  await writeSituations(sql, EVENTS, [situationDraft("new", {}, EVENTS)], ago(18 * DAY));
  await sql`
    INSERT INTO conditions.source_status (source, last_success_at, last_attempt_at,
      accepted_finished_at, accepted_cadence_sec, accepted_slowest_cadence_sec,
      accepted_freshness_window_sec, updated_at)
    VALUES (${EVENTS}, ${ago(17 * DAY)}, ${ago(17 * DAY)}, ${ago(17 * DAY)}, 60, 60, 600, now())
    ON CONFLICT (source) DO NOTHING`;
  await sql`
    INSERT INTO conditions.source_poll_attempt (source, attempted_at, outcome, network_validated)
    VALUES (${EVENTS}, ${ago(40 * DAY)}, 'failed', false), (${EVENTS}, now(), 'running', false)`;
  await sql`
    INSERT INTO conditions.raw_payload (source_id, hash, url_key, bytes_raw, bytes_stored,
      first_fetched_at, last_seen_at, tier, storage_key, evicted_at)
    VALUES (${EVENTS}, ${String(Math.random())}, 'u', 1, 1, ${ago(40 * DAY)}, ${ago(40 * DAY)},
            'situation', 'k', ${ago(40 * DAY)})`;
  await seedSpeedHour(sql, FLOW, "a", Array(40).fill(90), new Date(Date.now() - 2 * 3_600_000));
  await sql`UPDATE conditions.source SET fusion_withheld = NULL`;
}

/** Everything the jobs may change, as one digest. */
async function contents(): Promise<string> {
  const tables = await db.sql<{ name: string }[]>`
    SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'conditions' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND c.relname <> 'ingest_role_lease' ORDER BY 1`;
  const parts: string[] = [];
  for (const { name } of tables) {
    const [row] = await db.sql.unsafe<{ digest: string | null }[]>(
      `SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS digest FROM conditions.${name} t`,
    );
    parts.push(`${name}=${row?.digest}`);
  }
  const partitions = await db.sql`
    SELECT count(*) AS n FROM pg_inherits WHERE inhparent = 'conditions.observation'::regclass`;
  return [...parts, JSON.stringify(partitions)].join("\n");
}

/** Registers every job of the primary and runs each once; returns what went wrong. */
async function runAll(): Promise<string[]> {
  const errors: string[] = [];
  const log = vi.spyOn(coreLog, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  const warn = vi.spyOn(coreLog, "warn").mockImplementation((...args: unknown[]) => {
    if (/failed|superseded/.test(args.map(String).join(" ")))
      errors.push(args.map(String).join(" "));
  });
  jobs.clear();
  const [sql, maintenanceSql] = pools as [postgres.Sql, postgres.Sql];
  const authority = { ...(await held()), store: db.sql };
  const background: BackgroundJob[] = [];
  startRecordJobs(sql, maintenanceSql, { registry, instanceId: INSTANCE, authority });
  startScheduler(sql, maintenanceSql, new FeedStatusStore(), testPlan([], { role: "primary" }), {
    authority,
    secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
  });
  cleanUpAfterPolicyChange({
    sql,
    maintenanceSql,
    authority,
    role: "primary",
    registry,
    instanceId: INSTANCE,
    background: (job) => background.push(job),
  });
  for (const job of background) await job.done;
  for (const run of jobs.values()) await run();
  log.mockRestore();
  error.mockRestore();
  warn.mockRestore();
  return errors;
}

let held: () => ReturnType<typeof testAuthority>;
beforeEach(() => {
  held = () => testAuthority(db.sql);
});

it("every job of the role writes in transactions alone", async () => {
  await work();
  expect(await runAll()).toEqual([]);
  expect(jobs.size).toBeGreaterThan(12);
}, 60_000);

it("no job of the role stores anything once it is lost, whenever that was", async () => {
  await work();
  const authority = await testAuthority(db.sql);
  // The process does not know yet: its own clock still trusts the lease.
  held = async () => authority;
  await db.sql`UPDATE conditions.ingest_role_lease SET expires_at = clock_timestamp()`;
  const before = await contents();
  const errors = await runAll();
  expect(await contents()).toBe(before);
  // Refused, and nothing else: no job went wrong in another way.
  expect(errors.filter((e) => !/no longer holds the role|superseded/.test(e))).toEqual([]);
  expect(errors.length).toBeGreaterThan(5);
}, 60_000);
