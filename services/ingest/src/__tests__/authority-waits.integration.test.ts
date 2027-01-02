import type { CatalogFeed } from "@openconditions/ingest-framework";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { workGate } from "../authority/dispatch.js";
import {
  claimRole,
  type RoleOwner,
  releaseRole,
  renewRole,
  type WorkAuthority,
} from "../authority/lease.js";
import { closeAbandonedAttempts, guardEffects, type WorkPermit } from "../authority/permit.js";
import { underRole } from "../authority/role-sql.js";
import { carryOut } from "../authority/work.js";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { bindTravelTimeRoutes } from "../pipeline/travel-time-match.js";
import { admitWork, approveFeed } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { lossyProxy } from "./helpers/lossy-proxy.js";

/**
 * What authority is worth while something waits: every wait here is one the
 * test holds, and ends when the test says so.
 */

const feed = repoFeed("fr-irve-charging") as CatalogFeed;
const AT = "2030-01-01T00:00:00.000Z";
const ADOPTED = { revision: 0, release: null, report: {} };

let db: TestDatabase;
/** The process under test. */
let sql: postgres.Sql;
/** Whoever acts beside it. */
let other: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;
  other = postgres(db.url, { max: 4, onnotice: () => {} });
  await sql`CREATE TABLE conditions.job_probe (job text)`;
}, 60_000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.ingest_role_lease, conditions.source_approval,
    conditions.source_poll_attempt, conditions.source_status, conditions.source_endpoint, conditions.dispatch_reservation,
    conditions.provider_account, conditions.instance_state, conditions.job_probe`;
});
afterAll(async () => {
  await other?.end();
  await db?.close();
}, 30_000);

async function authorityOf(
  store: postgres.Sql = sql,
  role: "primary" | "heavy" = "primary",
): Promise<WorkAuthority> {
  const owner = await claimRole(sql, { role, holder: `test-${role}`, compatibility: "c" });
  if (owner === undefined) throw new Error("the role was not free");
  return { owner, assured: true, signal: new AbortController().signal, store };
}

const admitPoll = (authority: WorkAuthority) =>
  admitWork(authority, { feed, purpose: "poll", at: AT });

async function permitOf(authority: WorkAuthority): Promise<WorkPermit> {
  const admission = await admitPoll(authority);
  if (!("permit" in admission)) throw new Error(JSON.stringify(admission));
  return admission.permit;
}

const waiters = async () =>
  (
    await other`SELECT 1 FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`
  ).length;
const untilWaiting = (n = 1) =>
  expect.poll(waiters, { timeout: 10_000, interval: 5 }).toBeGreaterThanOrEqual(n);

/** Holds what `lock` takes until the returned function is called. */
async function holding(lock: (tx: postgres.ReservedSql) => Promise<unknown>) {
  const held = await other.reserve();
  await held`BEGIN`;
  await lock(held);
  return async () => {
    await held`COMMIT`;
    held.release();
  };
}

const lapse = () =>
  other`UPDATE conditions.ingest_role_lease SET expires_at = clock_timestamp() - interval '1 ms'`;
const reservations = () => other`SELECT 1 FROM conditions.dispatch_reservation`;
/** The feed is given to the other process, or back. */
const assign = (role: "primary" | "heavy") => approveFeed(other, feed, role);

describe("a renewal beside long work of its role", () => {
  /** Runs `job` and renews the lease once its work holds what it read, before it commits. */
  async function renewedDuring(table: string, job: (sql: postgres.Sql) => Promise<unknown>) {
    const authority = await authorityOf();
    const release = await holding((tx) =>
      tx.unsafe(`LOCK TABLE conditions.${table} IN ACCESS EXCLUSIVE MODE`),
    );
    const running = job(underRole(sql, authority));
    await untilWaiting();
    expect(await renewRole(other, authority.owner, ADOPTED)).toBeDefined();
    await release();
    return running;
  }

  it("lets a refresh of the segment speeds commit", async () => {
    await renewedDuring("segment_speed_publication", (role) => refreshSegmentSpeed(role, () => AT));
    expect(await sql`SELECT published_at FROM conditions.segment_speed_publication`).toMatchObject([
      { published_at: new Date(AT) },
    ]);
  });

  it("lets the routes of travel times be bound", async () => {
    await expect(
      renewedDuring("road_graph_state", (role) => bindTravelTimeRoutes(role, () => AT)),
    ).resolves.toMatchObject({ bound: 0 });
  });

  it("neither waits for a publication that is about to commit nor holds it up", async () => {
    await approveFeed(sql, feed);
    const authority = await authorityOf();
    const permit = await permitOf(authority);
    await sql.begin(async (tx) => {
      await guardEffects(tx, permit);
      const renewed = renewRole(other, authority.owner, ADOPTED).then(() => "renewed");
      const waiting = expect
        .poll(waiters, { timeout: 2_000, interval: 5 })
        .toBeGreaterThan(0)
        .then(
          () => "waited",
          () => "never waited",
        );
      expect(await Promise.race([renewed, waiting])).toBe("renewed");
    });
  });

  it("still loses to a successor, whatever the job read before", async () => {
    const authority = await authorityOf();
    const job = underRole(sql, authority).begin("isolation level repeatable read", async (tx) => {
      await tx`SELECT 1 FROM conditions.ingest_role_lease`;
      await tx`INSERT INTO conditions.job_probe VALUES ('late')`;
      await other`UPDATE conditions.ingest_role_lease SET expires_at = now() - interval '1 min'`;
      expect(
        await claimRole(other, { role: "primary", holder: "next", compatibility: "c" }),
      ).toMatchObject({ incarnation: 2 });
    });
    await expect(job).rejects.toThrow();
    expect(await sql`SELECT 1 FROM conditions.job_probe`).toHaveLength(0);
  });

  it("does not stand in for the lease of a job that took too long", async () => {
    const authority = await authorityOf();
    const job = underRole(sql, authority).begin("isolation level repeatable read", async (tx) => {
      await tx`INSERT INTO conditions.job_probe VALUES ('late')`;
      await lapse();
    });
    await expect(job).rejects.toThrow();
    expect(await sql`SELECT 1 FROM conditions.job_probe`).toHaveLength(0);
  });
});

describe("authority after a wait", () => {
  /** Until the database's clock passed the lease's end, while whoever waits goes on waiting. */
  const untilLapsed = () =>
    expect
      .poll(
        async () =>
          (
            await other`SELECT 1 FROM conditions.ingest_role_lease
                        WHERE expires_at < clock_timestamp()`
          ).length,
        { timeout: 10_000, interval: 5 },
      )
      .toBe(1);

  it("does not renew a lease that lapsed while the renewal waited", async () => {
    const { owner } = await authorityOf();
    await other`UPDATE conditions.ingest_role_lease
                   SET expires_at = clock_timestamp() + interval '300 ms'`;
    const release = await holding(
      (tx) => tx`SELECT 1 FROM conditions.ingest_role_lease FOR UPDATE`,
    );
    const renewal = renewRole(sql, owner, ADOPTED);
    await untilWaiting();
    await untilLapsed();
    await release();
    expect(await renewal).toBeUndefined();
  });

  it("commits nothing of a publication whose lease lapsed while it waited for its approval", async () => {
    await approveFeed(sql, feed);
    const authority = await authorityOf();
    const permit = await permitOf(authority);
    const release = await holding((tx) => tx`SELECT 1 FROM conditions.source_approval FOR UPDATE`);
    const publication = sql.begin(async (tx) => {
      await tx`INSERT INTO conditions.job_probe VALUES ('late')`;
      await guardEffects(tx, permit);
    });
    await untilWaiting();
    await lapse();
    await release();
    await expect(publication).rejects.toThrow(/no longer holds the role/);
    expect(await sql`SELECT 1 FROM conditions.job_probe`).toHaveLength(0);
  });

  it("sends no request whose permit was revoked while its reservation waited", async () => {
    await approveFeed(sql, feed);
    const authority = await authorityOf();
    const permit = await permitOf(authority);
    const release = await holding(
      (tx) => tx`SELECT 1 FROM conditions.source_poll_attempt FOR UPDATE`,
    );
    const reserved = workGate(authority, permit)
      .gate({ host: "example.test", timeoutMs: 1_000 })
      .then(
        () => true,
        () => false,
      );
    await untilWaiting();
    // Either the change waits for the request it came after, or the request sees the change.
    const changed = assign("heavy").then(() => "committed");
    const first = await Promise.race([changed, untilWaiting(2).then(() => "waiting")]);
    await release();
    expect(await reserved).toBe(first === "waiting");
    await changed;
    expect(await reservations()).toHaveLength(first === "waiting" ? 1 : 0);
  });

  it("sends no request once its lease lapsed while the reservation waited", async () => {
    await approveFeed(sql, feed);
    const authority = await authorityOf();
    const permit = await permitOf(authority);
    const release = await holding((tx) => tx`SELECT 1 FROM conditions.source_approval FOR UPDATE`);
    const reserved = workGate(authority, permit).gate({ host: "example.test", timeoutMs: 1_000 });
    reserved.catch(() => {});
    await untilWaiting();
    await lapse();
    await release();
    await expect(reserved).rejects.toThrow(/superseded/);
    expect(await reservations()).toHaveLength(0);
  });

  it("admits nothing that lost its grounds while it waited for the work before", async () => {
    await approveFeed(sql, feed);
    const authority = await authorityOf();
    await permitOf(authority);
    const release = await holding(
      (tx) => tx`SELECT 1 FROM conditions.source_poll_attempt FOR UPDATE`,
    );
    const admission = admitPoll(authority);
    await untilWaiting();
    await lapse();
    await release();
    expect(await admission).toEqual({ refused: { reason: "not_owner" } });
  });

  it("does not hand a role over while a publication that was judged under it commits", async () => {
    await approveFeed(sql, feed);
    const authority = await authorityOf();
    const permit = await permitOf(authority);
    await sql.begin(async (tx) => {
      await guardEffects(tx, permit);
      await other`UPDATE conditions.ingest_role_lease SET expires_at = now() - interval '1 min'`;
      expect(
        await claimRole(other, { role: "primary", holder: "next", compatibility: "c" }),
      ).toBeUndefined();
    });
    expect(
      await claimRole(other, { role: "primary", holder: "next", compatibility: "c" }),
    ).toMatchObject({ incarnation: 2 });
  });
});

describe("work of a feed that was given away and came back", () => {
  it.each([["another process", () => assign("heavy"), () => assign("primary")]] as const)(
    "ends with the first change to %s, for good",
    async (_to, away, back) => {
      await approveFeed(sql, feed);
      const authority = await authorityOf();
      const permit = await permitOf(authority);
      const { gate } = workGate(authority, permit);
      await away();
      await back();
      await expect(gate({ host: "example.test", timeoutMs: 1_000 })).rejects.toThrow(/superseded/);
      await expect(sql.begin((tx) => guardEffects(tx, permit))).rejects.toThrow(/approval changed/);
      // What is admitted now is the feed's.
      expect(await admitPoll(authority)).toHaveProperty("permit");
    },
  );
});

describe("a commit whose answer is lost", () => {
  /** A process whose connections run through a proxy that can break them. */
  async function lossy(run: (store: postgres.Sql, lose: ProxyLoss) => Promise<void>) {
    const proxy = await lossyProxy(db.url);
    const store = postgres(proxy.url, { max: 1, onnotice: () => {} });
    try {
      await run(store, (loss) => void proxy.loseNext(loss));
    } finally {
      await store.end({ timeout: 1 });
      await proxy.close();
    }
  }
  type ProxyLoss = (loss: "answer" | "commit") => void;

  it("leaves no feed behind that nobody polls: an admission is found out and goes on", async () => {
    await approveFeed(sql, feed);
    await lossy(async (store, lose) => {
      const authority = await authorityOf(store);
      lose("answer");
      const permit = await permitOf(authority);
      const [attempt] = await sql`SELECT id, outcome FROM conditions.source_poll_attempt`;
      expect(attempt).toMatchObject({ id: String(permit.attemptId), outcome: "running" });
      expect(await admitPoll(authority)).toEqual({ refused: { reason: "busy" } });
    });
  });

  it("does not take an admission that never arrived for one", async () => {
    await approveFeed(sql, feed);
    await lossy(async (store, lose) => {
      const authority = await authorityOf(store);
      lose("commit");
      await expect(admitPoll(authority)).rejects.toThrow();
      expect(await sql`SELECT 1 FROM conditions.source_poll_attempt`).toHaveLength(0);
      expect(await admitPoll(authority)).toHaveProperty("permit");
    });
  });

  it("lets the next admission close what nobody could find out about", async () => {
    await approveFeed(sql, feed);
    await lossy(async (store, lose) => {
      // Nor is there anywhere left to ask.
      const closed = Object.assign(new Error("closed"), { code: "CONNECTION_ENDED" });
      const authority = await authorityOf(
        new Proxy(store, { apply: () => Promise.reject(closed) }),
      );
      lose("answer");
      await expect(admitPoll(authority)).rejects.toThrow();
      const next = { ...authority, store };
      const permit = await permitOf(next);
      expect(
        await sql`SELECT id, outcome FROM conditions.source_poll_attempt ORDER BY id`,
      ).toMatchObject([{ outcome: "superseded" }, { id: String(permit.attemptId) }]);
      expect(await closeAbandonedAttempts(sql)).toBe(0);
    });
  });

  it("is a commit: work that stored its effects ended well", async () => {
    await approveFeed(sql, feed);
    await lossy(async (store, lose) => {
      const authority = await authorityOf();
      const permit = await permitOf(authority);
      const end = await carryOut({ authority, sql: store }, permit, {
        name: feed.id,
        run: async (work) => {
          lose("answer");
          await work.commit((tx) => tx`INSERT INTO conditions.job_probe VALUES ('kept')`);
          lose("answer");
          await work.close(async () => ({ ...TERMINAL, outcome: "changed" }));
          return "done";
        },
      });
      expect(end).toEqual({ result: "done" });
      expect(await sql`SELECT job FROM conditions.job_probe`).toMatchObject([{ job: "kept" }]);
      expect(await sql`SELECT outcome FROM conditions.source_poll_attempt`).toMatchObject([
        { outcome: "changed" },
      ]);
    });
  });

  it("reserves nothing for a request that is then not sent", async () => {
    await approveFeed(sql, feed);
    await lossy(async (store, lose) => {
      const authority = await authorityOf(store);
      const permit = await permitOf(authority);
      const { gate } = workGate(authority, permit);
      lose("answer");
      const settled = await gate({ host: "example.test", timeoutMs: 1_000 });
      expect(await reservations()).toHaveLength(1);
      settled?.();
      await expect.poll(async () => (await reservations()).length).toBe(0);
    });
  });
});

const TERMINAL = {
  networkValidated: false,
  published: false,
  activeEvents: null,
  inserted: null,
  updated: null,
  deleted: null,
  rejected: null,
  durationMs: null,
  partitions: null,
  error: null,
  payloadHashes: null,
};

describe("a role that is given up", () => {
  it("is not, while a request is just being reserved under it", async () => {
    await approveFeed(sql, feed);
    const authority = await authorityOf();
    const permit = await permitOf(authority);
    const release = await holding(
      (tx) => tx`SELECT 1 FROM conditions.source_poll_attempt FOR UPDATE`,
    );
    const reserved = workGate(authority, permit).gate({ host: "example.test", timeoutMs: 60_000 });
    await untilWaiting();
    const released = releaseRole(other, authority.owner as RoleOwner);
    const first = await Promise.race([
      released.then(() => "released"),
      untilWaiting(2).then(() => "waiting"),
    ]);
    await release();
    const sent = await reserved.then(
      () => true,
      () => false,
    );
    // One of the two: never a role that is free with a request of its owner on the wire.
    expect(sent).toBe(first === "waiting");
    expect(await released).toBe(first !== "waiting");
  });
});
