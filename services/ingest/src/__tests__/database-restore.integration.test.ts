import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isInstanceHeld, recordErasure } from "@openconditions/core/server";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pollKey } from "../acquisition/execution.js";
import { claimRole, releaseRole } from "../authority/lease.js";
import { createPreflightResponder } from "../instance/adoption.js";
import type { InstanceContext } from "../instance/basis.js";
import { InstanceOperations } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { readRoleView } from "../instance/view.js";
import { discardReplaced, lastRequests } from "../pipeline/poll-schedule.js";
import { createRoleState, rolesDue } from "../pipeline/run-types.js";
import { databaseMarker, holdUnnoted, unnotedRestore } from "../setup/database-mark.js";
import { archiveReadiness } from "../setup/recovery.js";
import {
  GEONET,
  INSTANCE,
  IRVE,
  MINETUR,
  type TestInstance,
  testInstance,
  WHO,
} from "./helpers/instance.js";

/** A backup of the database brings back what was taken away after it: nothing may go by that. */

const CONFIRMED = { previousStopped: true, restrictionsCurrent: true };
const OWNER = { role: "primary" as const, holder: "test", compatibility: "test" };

let t: TestInstance;
let env: NodeJS.ProcessEnv;
const heartbeats: ReturnType<typeof setInterval>[] = [];
const copies: TestDatabase[] = [];
beforeEach(async () => {
  t = await testInstance();
  env = { ...t.ctx.env, OPENCONDITIONS_STATE_DIR: join(t.directory, "state") };
}, 60_000);
afterEach(async () => {
  for (const timer of heartbeats.splice(0)) clearInterval(timer);
  for (const copy of copies.splice(0)) await copy.close();
  await t?.close();
});

/** The same deployment on a database that was restored from a backup of `t`'s as it is now. */
async function backup() {
  const db = await createTestDatabase({ copyOf: t.db, pool: { max: 4 } });
  copies.push(db);
  const ctx: InstanceContext = { ...t.ctx, sql: db.sql, env };
  return { ctx, sql: db.sql, operations: new InstanceOperations(ctx) };
}
/** What a process does with the database before it works, as `index.ts` has it. */
async function start(ctx: InstanceContext) {
  const unnoted = await unnotedRestore(ctx.sql, INSTANCE, env);
  const owner = await claimRole(ctx.sql, OWNER);
  if (unnoted !== undefined) await holdUnnoted(ctx.sql, unnoted);
  await settleInstance(ctx);
  if (!owner) throw new Error("expected an active primary");
  const respond = createPreflightResponder(ctx);
  heartbeats.push(setInterval(() => respond(owner), 50));
  return { unnoted, owner, view: await readRoleView(ctx, "primary") };
}

describe("a database that was restored from a backup", () => {
  it("polls and serves nothing of what was denied after the backup, until its operator said so", async () => {
    await t.approve(IRVE, GEONET);
    const restored = await backup();
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });

    const { view, unnoted } = await start(restored.ctx);
    expect(unnoted).toBeDefined();
    // The backup knows the approval alone, and would have gone by it.
    expect(view.held).toBe(true);
    expect([view.plan.bulk, view.plan.onDemand]).toEqual([[], []]);
    const { recovery } = await restored.operations.status();
    expect(recovery).toMatchObject({
      state: "held",
      origin: "database",
      holds: ["restrictions_current", "previous_stopped"],
    });
    expect(recovery!.lost[0]!.what).toMatch(/^everything collected, reported and decided between/);

    await expect(
      restored.operations.resume({ ...WHO, previousStopped: true, restrictionsCurrent: false }),
    ).rejects.toThrow(/the backup is of .*: deny, revoke, erase and block again/);
    await restored.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
    await restored.operations.resume({ ...WHO, ...CONFIRMED });
    expect(await isInstanceHeld(restored.sql)).toBe(false);
    const after = await readRoleView(restored.ctx, "primary");
    expect(after.held).toBe(false);
    expect(after.plan.bulk.map(({ id }) => id)).toEqual([GEONET]);
    // And it is this database's from now on: the next start finds nothing to hold.
    expect(await unnotedRestore(restored.sql, INSTANCE, env)).toBeUndefined();
  }, 60_000);

  it("keeps the archive waiting for fresh successes after a database restore", async () => {
    await t.approve(IRVE, GEONET);
    await t.sql`
      INSERT INTO conditions.source_status (source, accepted_finished_at, accepted_cadence_sec,
        accepted_slowest_cadence_sec, accepted_freshness_window_sec)
      SELECT unnest(${[IRVE, GEONET]}::text[]), now() - interval '30 days', 60, 60, 900`;
    const { ctx, operations, sql } = await backup();
    await start(ctx);
    expect(await archiveReadiness(sql)).toBe("waiting");
    await operations.resume({ ...WHO, ...CONFIRMED });
    expect((await operations.status()).recovery?.state).toBe("rebuilding");
    expect(await archiveReadiness(sql)).toBe("waiting");
    await sql`UPDATE conditions.source_status SET accepted_finished_at = now() WHERE source = ${IRVE}`;
    expect(await archiveReadiness(sql)).toBe("waiting");
    await settleInstance(ctx);
    expect(await archiveReadiness(sql)).toBe("waiting");
    await sql`UPDATE conditions.instance_recovery SET restored_at = now() - interval '9 days',
              resumed_at = now() - interval '8 days'`;
    expect(await archiveReadiness(sql)).toBe("partial");
    await sql`UPDATE conditions.source_status SET accepted_finished_at = now(),
      accepted_readings_at = accepted_finished_at WHERE source = ${GEONET}`;
    expect(await archiveReadiness(sql)).toBe("partial");
    expect((await operations.status()).recovery?.state).toBe("rebuilding");
    await sql`UPDATE conditions.source_status SET accepted_readings_at = NULL WHERE source = ${GEONET}`;
    expect(await archiveReadiness(sql)).toBe("ready");
    expect((await operations.status()).recovery?.state).toBe("complete");
  }, 60_000);

  it("counts every budget of before as spent, whatever the backup says of it", async () => {
    await t.approve(IRVE, MINETUR);
    await t.sql`
      INSERT INTO conditions.on_demand_quota (source_id, tokens, refilled_at, days)
      SELECT source_id, 50, now() - interval '1 day', jsonb_build_object((current_date - 1)::text, 1)
        FROM conditions.source_approval ON CONFLICT DO NOTHING`;
    const { plan: polled } = await readRoleView(t.ctx, "primary");
    const irve = polled.bulk.find(({ id }) => id === IRVE)!;
    const roles = ["main", "status", "tariffs"];
    await t.sql`
      INSERT INTO conditions.provider_account (key, opened_at, accepted_attempt_id)
      SELECT unnest(${roles.map((role) => pollKey(irve, role))}::text[]), now() - interval '20 minutes', 7`;
    await t.sql`INSERT INTO conditions.provider_account (key, opened_at, requests)
      VALUES ('daily source other', now(), 5)`;
    const restored = await backup();
    await start(restored.ctx);
    await restored.operations.resume({ ...WHO, ...CONFIRMED });
    const reserved = await restored.sql<{ source_id: string }[]>`
      SELECT source_id FROM conditions.dispatch_reservation WHERE clear_at > now() ORDER BY 1`;
    expect(reserved.map(({ source_id }) => source_id)).toEqual(
      expect.arrayContaining([IRVE, MINETUR]),
    );
    const { recovery } = await restored.operations.status();
    const [window] = await restored.sql<{ at: Date }[]>`
      SELECT max(clear_at) AS at FROM conditions.dispatch_reservation WHERE source_id = ${IRVE}`;
    // Its live status comes every ten minutes. Its daily files hold none of that up.
    const waited = window!.at.getTime() - Date.parse(recovery!.resumedAt!);
    expect(waited).toBeGreaterThanOrEqual(600_000);
    expect(waited).toBeLessThan(900_000);
    expect(
      recovery!.products.find((p) => p.product === "charging/charging")?.waiting,
    ).toContainEqual({ id: IRVE, why: expect.stringContaining(window!.at.toISOString()) });
    // A cold process asks for everything it lacks within the hour. An answer of after the
    // backup is none of this database's. What was spent of a limit stays spent.
    const now = new Date().toISOString();
    const last = await restored.sql.begin((tx) => lastRequests(tx, irve, now));
    const dueIn = (minutes: number) =>
      rolesDue(irve, createRoleState(), Date.parse(now) + minutes * 60_000, undefined, last);
    expect(dueIn(30)).toEqual(["status"]);
    expect(dueIn(41)).toEqual(roles);
    const later = createRoleState();
    later.acceptedRevision = { main: 9, tariffs: 7 };
    later.lastFetchedAt = { main: Date.parse(now), tariffs: Date.parse(now) };
    discardReplaced(irve, later, last.accepted, undefined);
    expect(Object.keys(later.lastFetchedAt)).toEqual(["tariffs"]);
    expect(
      await restored.sql`SELECT requests FROM conditions.provider_account WHERE key = 'daily source other'`,
    ).toEqual([{ requests: 5 }]);
    // Read before the backup is not read since: none of it passes for current.
    expect(recovery).toMatchObject({ state: "rebuilding" });
  }, 60_000);

  it("keeps an erasure that is repeated, and the record of it says how many alone", async () => {
    const id = `oc:situation:${INSTANCE}:erased-1`;
    const restored = await backup();
    await recordErasure(t.sql, id, new Date().toISOString());
    await start(restored.ctx);
    await restored.operations.repeatErasures([id], WHO);
    expect(
      (await restored.sql`SELECT count(*)::int AS n FROM conditions.federation_tombstone`)[0],
    ).toEqual({ n: 1 });
  }, 60_000);
});

describe("a database that was rolled back in place", () => {
  const mark = () => join(env["OPENCONDITIONS_STATE_DIR"] as string, "database-mark-primary.json");
  /** Lets a process note how far the database got, and waits until it has. */
  async function noted() {
    databaseMarker(t.sql, { role: "primary", instanceId: INSTANCE, env })();
    await expect.poll(() => readFile(mark(), "utf8").catch(() => undefined)).toBeDefined();
    return JSON.parse(await readFile(mark(), "utf8"));
  }

  it("is held when it lacks a decision, or a renewal, this volume has seen", async () => {
    const { owner } = await start(t.ctx);
    const seen = await noted();
    expect(seen).toMatchObject({ instance: INSTANCE, incarnation: owner.incarnation });
    await releaseRole(t.sql, owner);
    expect(await unnotedRestore(t.sql, INSTANCE, env)).toBeUndefined();
    for (const ahead of [
      { revision: seen.revision + 1 },
      { incarnation: seen.incarnation + 1 },
      { leasedUntil: new Date(Date.parse(seen.leasedUntil) + 1).toISOString() },
    ]) {
      await writeFile(mark(), JSON.stringify({ ...seen, ...ahead }));
      expect(await unnotedRestore(t.sql, INSTANCE, env), JSON.stringify(ahead)).toBeDefined();
    }
    const { view } = await start(t.ctx);
    expect(view.held).toBe(true);
    // Its operator answers for what the volume remembers, also where another one still does.
    await t.operations.resume({ ...WHO, ...CONFIRMED });
    expect(await unnotedRestore(t.sql, INSTANCE, env)).toBeUndefined();
  }, 60_000);

  it("is not taken for one by a mark of another instance, or one that is damaged", async () => {
    await mkdir(join(mark(), ".."), { recursive: true });
    for (const text of [
      "{",
      JSON.stringify({
        instance: "b.example.org",
        revision: 999,
        incarnation: 9,
        leasedUntil: "2099-01-01T00:00:00.000Z",
      }),
    ]) {
      await writeFile(mark(), text);
      expect(await unnotedRestore(t.sql, INSTANCE, env)).toBeUndefined();
    }
  }, 60_000);
});
