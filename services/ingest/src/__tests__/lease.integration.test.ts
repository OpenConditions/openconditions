import { advanceInstanceRevision } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimRole,
  OwnershipLost,
  RoleLease,
  type RoleLeaseOptions,
  type RoleOwner,
  readRoleHolders,
  releaseRole,
  renewRole,
} from "../authority/lease.js";
import { RoleTaken, takeRole } from "../authority/takeover.js";

/** A process that acts on `revision` and runs no release. */
const BROKEN = { code: "importer", message: "broken" } as const;
const adoption = (revision: number) => ({ revision, release: null, report: {} });

/** Short enough to wait out, in the proportions of the service's own. */
const timing = { durationMs: 600, renewMs: 100, safetyMs: 100, takeoverMs: 100 };
const LONG = { durationMs: 60_000, renewMs: 5_000, safetyMs: 5_000, takeoverMs: 5_000 };

let db: TestDatabase;
/** Two processes' connections. */
let a: postgres.Sql;
let b: postgres.Sql;
const leases: RoleLease[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  [a, b] = [1, 2].map(() => postgres(db.url, { max: 1, onnotice: () => {} })) as [
    postgres.Sql,
    postgres.Sql,
  ];
}, 60_000);
beforeEach(async () => {
  await db.sql`TRUNCATE conditions.ingest_role_lease, conditions.instance_state,
    conditions.dispatch_reservation`;
});
afterEach(() => {
  for (const lease of leases.splice(0)) lease.lose("the test ended");
  vi.restoreAllMocks();
});
afterAll(async () => {
  await Promise.all([a?.end(), b?.end()]);
  await db?.close();
}, 30_000);

const claim = (sql: postgres.Sql, holder: string, over = LONG, role = "primary" as const) =>
  claimRole(sql, { role, holder, compatibility: "c" }, over);
/** Moves the lease's expiry, as time passing or the database's clock stepping would. */
const expireIn = (seconds: number) =>
  db.sql`UPDATE conditions.ingest_role_lease
            SET expires_at = clock_timestamp() + make_interval(secs => ${seconds})`;
const lease = (sql: postgres.Sql, owner: RoleOwner, over: Partial<RoleLeaseOptions> = {}) => {
  const kept = new RoleLease(sql, owner, {
    store: sql,
    claimedAt: 0,
    clock: () => 0,
    timing: LONG,
    ...over,
  });
  leases.push(kept);
  return kept;
};

describe("one lease per role", () => {
  it("has one winner, and gives each role its own", async () => {
    const claims = await Promise.all([claim(a, "a"), claim(b, "b")]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(
      await claimRole(b, { role: "heavy", holder: "b", compatibility: "c" }, LONG),
    ).toMatchObject({ role: "heavy", incarnation: 1 });
  });

  it("passes on after a lapse and its margin, or a release, each time with another number", async () => {
    const first = (await claim(a, "a"))!;
    await expireIn(-4);
    // Lapsed, and not long enough ago for another process.
    expect(await claim(b, "b")).toBeUndefined();
    await expireIn(-6);
    const second = (await claim(b, "b"))!;
    expect(second.incarnation).toBe(first.incarnation + 1);
    expect(await releaseRole(b, second)).toBe(true);
    // The same process again is another owner.
    expect((await claim(b, "b"))?.incarnation).toBe(second.incarnation + 1);
  });

  it("is not revived by a late renewal, with or without a successor", async () => {
    const owner = (await claim(a, "a"))!;
    await expireIn(-0.001);
    expect(await renewRole(a, owner, adoption(0), LONG)).toBeUndefined();
    expect((await readRoleHolders(db.sql, LONG)).get("primary")).toMatchObject({ live: false });
    await expireIn(-6);
    const next = (await claim(b, "b"))!;
    expect(await renewRole(a, owner, adoption(0), LONG)).toBeUndefined();
    expect(await releaseRole(a, owner)).toBe(false);
    expect((await readRoleHolders(db.sql, LONG)).get("primary")).toMatchObject({
      holder: "b",
      incarnation: next.incarnation,
      live: true,
    });
  });

  it("is not given up while one of its requests may still be under way", async () => {
    const owner = (await claim(a, "a"))!;
    const reserve = (clearAt: string) => db.sql`
      INSERT INTO conditions.dispatch_reservation
        (source_id, scope, attempt_id, role, incarnation, generation, host, reserved_at, clear_at)
      VALUES ('x', 'source', 1, 'primary', ${owner.incarnation}, 0, 'h', now() - interval '1 min',
              clock_timestamp() + ${clearAt}::interval)`;
    await reserve("30 seconds");
    expect(await releaseRole(a, owner)).toBe(false);
    await db.sql`TRUNCATE conditions.dispatch_reservation`;
    await reserve("-1 second");
    expect(await releaseRole(a, owner)).toBe(true);
  });
});

describe("a kept lease", () => {
  it("counts its deadline from the start of a renewal, however late the answer", async () => {
    let now = 0;
    const kept = lease(a, (await claim(a, "a"))!, { clock: () => now });
    now = 54_999;
    expect(kept.assured).toBe(true);
    now = 55_000;
    expect(kept.assured).toBe(false);

    now = 10_000;
    // The database is held up: the renewal it takes at 10 s is only answered at 40 s.
    const block = await db.sql.reserve();
    try {
      await block`BEGIN`;
      await block`SELECT 1 FROM conditions.ingest_role_lease FOR UPDATE`;
      const renewal = kept.renew();
      await expect
        .poll(async () => (await db.sql`SELECT 1 FROM pg_locks WHERE NOT granted`).length)
        .toBeGreaterThan(0);
      now = 40_000;
      await block`COMMIT`;
      await renewal;
    } finally {
      block.release();
    }
    now = 64_999;
    expect(kept.assured).toBe(true);
    now = 65_000;
    expect(kept.assured).toBe(false);
  });

  it("survives a failed renewal within the deadline and stops at it, not after", async () => {
    let now = 0;
    const gone = postgres(db.url, { max: 1 });
    const kept = lease(gone, (await claim(a, "a"))!, { clock: () => now });
    await gone.end();
    now = 50_000;
    await kept.renew();
    expect(kept.assured).toBe(true);
    now = 56_000;
    await kept.renew();
    expect(kept.assured).toBe(false);
    expect(kept.signal.reason).toBeInstanceOf(OwnershipLost);
  });

  it("ends when the database's clock says it lapsed, whatever this process counted", async () => {
    const kept = lease(a, (await claim(a, "a"))!);
    await expireIn(-1);
    expect(kept.assured).toBe(true);
    await kept.renew();
    expect(kept.signal.aborted).toBe(true);
    expect(kept.assured).toBe(false);
  });

  it("lets a start that hangs lose the role, and one at work keep it", async () => {
    let now = 0;
    const options = { clock: () => now, startWithinMs: 20_000 };
    const stuck = lease(a, (await claim(a, "a"))!, options);
    now = 19_000;
    await stuck.renew();
    expect(stuck.assured).toBe(true);
    now = 21_000;
    await stuck.renew();
    expect(stuck.signal.reason).toMatchObject({ message: expect.stringMatching(/did not finish/) });
    await expireIn(-6);
    now = 0;
    const working = lease(b, (await claim(b, "b"))!, options);
    working.started();
    now = 21_000;
    await working.renew();
    expect(working.assured).toBe(true);
  });

  it("reads the instance's revision back, also one that came and went unannounced", async () => {
    const seen: number[] = [];
    const kept = lease(a, (await claim(a, "a"))!, { onRevision: (r) => seen.push(r.revision) });
    kept.adopted(adoption(0));
    await kept.renew();
    expect(seen).toEqual([]);
    // A to B to A: the state looks the same, the revision does not.
    await db.sql.begin((tx) => advanceInstanceRevision(tx));
    await db.sql.begin((tx) => advanceInstanceRevision(tx, { restricts: true }));
    await kept.renew();
    await kept.renew();
    // Told until the process acts on it.
    expect(seen).toEqual([2, 2]);
    kept.adopted({ ...adoption(2), report: { problems: { "xx-feed": BROKEN } } });
    await kept.renew();
    expect(seen).toEqual([2, 2]);
    expect((await readRoleHolders(db.sql)).get("primary")).toMatchObject({
      adoptedRevision: 2,
      report: { problems: { "xx-feed": BROKEN } },
    });
    await expect(
      db.sql.begin((tx) => advanceInstanceRevision(tx, { expected: 0 })),
    ).rejects.toThrow(/at revision 2, not 0/);
  });
});

describe("taking a role over", () => {
  const take = async (sql: postgres.Sql, over: object = {}) => {
    const taken = await takeRole(sql, { role: "primary", store: sql, timing, ...over });
    if (taken.state === "active") leases.push(taken.lease);
    return taken;
  };

  it("fails beside a process that renews, and outlasts one that was killed", async () => {
    const first = await take(a);
    await expect(take(b)).rejects.toThrow(RoleTaken);
    if (first.state !== "active") throw new Error("no role");
    // Killed: nothing renews it and nothing gave it up.
    first.lease.lose("killed");
    const next = await take(b);
    expect(next.state).toBe("active");
    if (next.state === "active") expect(next.lease.owner.incarnation).toBe(2);
  });

  it("waits as the one compatible standby and never holds the role meanwhile", async () => {
    const rolling = { compatibility: "same", timeoutMs: 10_000 };
    const first = await take(a, rolling);
    const next = await take(b, rolling);
    if (first.state !== "active" || next.state !== "standby") throw new Error("no standby");
    await expect(take(b, { ...rolling, compatibility: "other" })).rejects.toThrow(/stop-first/);
    await expect(take(b, rolling)).rejects.toThrow(/already waiting/);
    const signal = new AbortController().signal;
    const waiting = next.wait(signal);
    expect((await readRoleHolders(db.sql)).get("primary")).toMatchObject({
      incarnation: 1,
      live: true,
    });
    expect(await first.lease.release()).toBe(true);
    const lease = await waiting;
    leases.push(lease!);
    expect(lease?.owner.incarnation).toBe(2);
    expect(lease?.assured).toBe(true);
  });

  it("frees the standby's place when its wait ends", async () => {
    const rolling = { compatibility: "same", timeoutMs: 150 };
    await take(a, rolling);
    const timed = await take(b, rolling);
    if (timed.state !== "standby") throw new Error("no standby");
    await expect(timed.wait(new AbortController().signal)).rejects.toThrow(/timed out/);
    const cancelled = await take(b, { ...rolling, timeoutMs: 10_000 });
    if (cancelled.state !== "standby") throw new Error("no standby");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    expect(await cancelled.wait(controller.signal)).toBeUndefined();
    const unfit = await take(b, rolling);
    if (unfit.state !== "standby") throw new Error("no standby");
    // One that fails its own checks before it waits makes room as well.
    await expect(take(b, rolling)).rejects.toThrow(/already waiting/);
    await unfit.leave();
    expect((await take(b, rolling)).state).toBe("standby");
  });
});
