import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { underRole } from "../authority/role-sql.js";
import { shutdown } from "../shutdown.js";
import { testAuthority } from "./helpers/authority.js";

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await db.sql`CREATE TABLE conditions.probe_job (at timestamptz)`;
}, 120_000);
afterAll(async () => {
  await db?.close();
}, 30_000);

/** The service itself, as its container starts it, against the suite's database. */
function startIngest(env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: new URL("../../", import.meta.url).pathname,
    env: {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      DATABASE_URL: db.url,
      OPENCONDITIONS_INSTANCE_ID: "test.example.org",
      OPENCONDITIONS_SECRETS_KEY: "ab".repeat(32),
      HOST: "127.0.0.1",
      PORT: "0",
      ...env,
    },
  });
  let output = "";
  child.stdout.on("data", (data) => (output += String(data)));
  child.stderr.on("data", (data) => (output += String(data)));
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  return {
    exited,
    kill: () => child.kill("SIGKILL"),
    async says(text: string, withinMs = 40_000) {
      const deadline = Date.now() + withinMs;
      while (!output.includes(text)) {
        if (Date.now() > deadline || child.exitCode !== null) {
          throw new Error(`the process did not say "${text}":\n${output}`);
        }
        await sleep(100);
      }
    },
  };
}

describe("a process that loses its role", () => {
  it("ends while it still starts, whatever its start waits for", async () => {
    // Partition DDL waits for whoever else maintains them, a few seconds at a time.
    const blocker = postgres(db.url, { max: 1, onnotice: () => {} });
    await blocker`SELECT pg_advisory_lock(hashtext('conditions.observation partitions'))`;
    const ingest = startIngest();
    try {
      await ingest.says("partitions: a lock is held");
      await db.sql`UPDATE conditions.ingest_role_lease
                      SET expires_at = clock_timestamp() - interval '1 second'`;
      const lost = Date.now();
      expect(await Promise.race([ingest.exited, sleep(25_000).then(() => "still running")])).toBe(
        1,
      );
      // The next renewal finds it out, and the shutdown has its budget.
      expect(Date.now() - lost).toBeLessThan(20_000);
    } finally {
      ingest.kill();
      await blocker.end();
    }
  }, 90_000);

  it("closes its database in time and leaves nothing of a job under way", async () => {
    const authority = await testAuthority(db.sql);
    const pool = postgres(db.url, { max: 2, onnotice: () => {} });
    const maintenance = underRole(pool, authority);
    const job = maintenance
      .begin(async (tx) => {
        await tx`INSERT INTO conditions.probe_job VALUES (clock_timestamp())`;
        await tx`SELECT pg_sleep(15)`;
      })
      .then(
        () => "committed",
        () => "refused",
      );
    await sleep(300);
    await db.sql`UPDATE conditions.ingest_role_lease
                    SET expires_at = clock_timestamp() - interval '1 minute'`;
    const started = Date.now();
    await shutdown({ stop: [], background: [], databases: [pool], budgetMs: 200 });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await job).toBe("refused");
    expect(await db.sql`SELECT 1 FROM conditions.probe_job`).toHaveLength(0);
  }, 30_000);
});
