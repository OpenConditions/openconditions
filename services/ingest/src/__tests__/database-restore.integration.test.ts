import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isInstanceHeld, recordErasure, standingErasures } from "@openconditions/core/server";
import { ensureJournalEpoch } from "@openconditions/federation";
import { productionRegistry } from "@openconditions/model-registry";
import { eraseRecord, readInstanceRevision } from "@openconditions/storage";
import {
  acceptSource,
  createTestDatabase,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimRole, releaseRole } from "../authority/lease.js";
import { createPreflightResponder } from "../instance/adoption.js";
import type { InstanceContext } from "../instance/basis.js";
import { InstanceOperations } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { readRoleView } from "../instance/view.js";
import { runInstanceCommand } from "../ops/instance.js";
import { discardReplaced, lastRequests } from "../pipeline/poll-schedule.js";
import { createRoleState, rolesDue } from "../pipeline/run-types.js";
import { databaseMarker, holdUnnoted, unnotedRestore } from "../setup/database-mark.js";
import { archiveReadiness } from "../setup/recovery.js";
import { askedAt } from "./helpers/endpoint-account.js";
import {
  GEONET,
  INSTANCE,
  IRVE,
  MINETUR,
  type TestInstance,
  testInstance,
  WHO,
} from "./helpers/instance.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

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
  /** Runs one of the operator's commands on it, and returns what it printed. */
  const instance = async (...args: string[]) => {
    const said: string[] = [];
    const say = (line: string) => void said.push(line);
    const code = await runInstanceCommand(args, {
      env: {
        ...env,
        DATABASE_URL: db.url,
        OPENCONDITIONS_INSTANCE_ID: INSTANCE,
        OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
      },
      ask: async () => "",
      out: say,
      err: say,
    });
    return { code, said: said.join("\n") };
  };
  return { ctx, sql: db.sql, operations: new InstanceOperations(ctx), instance };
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

  describe("is held by its operator", () => {
    const heldFrom = async (sql: TestInstance["sql"]) => {
      const [row] = await sql<{ at: Date; backup: string | null }[]>`
        SELECT exported_at AS at, report ->> 'backup' AS backup FROM conditions.instance_recovery
         WHERE resumed_at IS NULL`;
      return row && { at: row.at.toISOString(), backup: row.backup };
    };
    const TAKEN = "2026-12-31T04:00:00.000Z";

    it("with the name and the time they give, though the restore tells of itself", async () => {
      const { sql, instance } = await backup();
      expect(await isInstanceHeld(sql)).toBe(true);
      const { code, said } = await instance(
        ...["setup", "hold", "--backup", "nightly", "--taken-at", TAKEN],
      );
      expect([code, said]).toEqual([0, expect.stringContaining("blocked since 2026-12-31T04:00")]);
      expect(await heldFrom(sql)).toEqual({ at: TAKEN, backup: "nightly" });
    }, 60_000);

    it("with the earlier of the two times where a service held it before them", async () => {
      const { ctx, sql, instance } = await backup();
      await start(ctx);
      const noticed = await heldFrom(sql);
      const { revision } = await readInstanceRevision(sql);
      expect(noticed).toMatchObject({ backup: null });
      await instance("setup", "hold", "--taken-at", "2099-01-01T00:00:00Z");
      expect(await heldFrom(sql)).toEqual(noticed);
      await instance("setup", "hold", "--backup", "nightly", "--taken-at", TAKEN);
      expect(await heldFrom(sql)).toEqual({ at: TAKEN, backup: "nightly" });
      await instance("setup", "hold");
      expect(await heldFrom(sql)).toEqual({ at: TAKEN, backup: "nightly" });
      // It was held all along: nobody has anything to follow.
      expect((await readInstanceRevision(sql)).revision).toBe(revision);
    }, 60_000);
  });

  it("keeps the archive waiting for fresh successes after a database restore", async () => {
    await t.approve(IRVE, GEONET);
    const before = new Date(Date.now() - 30 * 86_400_000);
    for (const source of [IRVE, GEONET]) await acceptSource(t.sql, source, before);
    const { ctx, operations, sql } = await backup();
    await start(ctx);
    expect(await archiveReadiness(sql)).toBe("waiting");
    await operations.resume({ ...WHO, ...CONFIRMED });
    expect((await operations.status()).recovery?.state).toBe("rebuilding");
    expect(await archiveReadiness(sql)).toBe("waiting");
    await acceptSource(sql, IRVE, new Date());
    expect(await archiveReadiness(sql)).toBe("waiting");
    await settleInstance(ctx);
    expect(await archiveReadiness(sql)).toBe("waiting");
    await sql`UPDATE conditions.instance_recovery SET restored_at = now() - interval '9 days',
              resumed_at = now() - interval '8 days'`;
    expect(await archiveReadiness(sql)).toBe("partial");
    await acceptSource(sql, GEONET, new Date(), { readings: before });
    expect(await archiveReadiness(sql)).toBe("partial");
    expect((await operations.status()).recovery?.state).toBe("rebuilding");
    await acceptSource(sql, GEONET, new Date());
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
    const asked = new Date(Date.now() - 5 * 60_000);
    await askedAt(t.sql, irve, Object.fromEntries(roles.map((role) => [role, asked])), 7);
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
    // A cold process asks for everything it lacks before the states lapse. An answer of after the
    // backup is none of this database's. What was spent of a limit stays spent.
    const now = new Date().toISOString();
    const last = await restored.sql.begin((tx) => lastRequests(tx, irve, now));
    const dueIn = (minutes: number) =>
      rolesDue(irve, createRoleState(), Date.parse(now) + minutes * 60_000, undefined, last);
    expect(dueIn(10)).toEqual(["status"]);
    expect(dueIn(16)).toEqual(roles);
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

  describe("with records that were erased after it", () => {
    const SOURCE = "de-autobahn-events";
    const gone = `oc:situation:${SOURCE}:zzgone 1`;
    const naming = (ref: string) => ({
      relations: [{ ref: { class: "situation", id: ref }, relation: "related" }],
    });
    const absent = `oc:situation:${SOURCE}:zzabsent`;

    /** A restored database that holds the erased record, one that refers to it and one to a record it lacks. */
    async function restoredWith() {
      const said = { headline: [{ lang: "de", text: "zzwords" }] };
      const drafts = [
        situationDraft("zzgone 1", said),
        situationDraft("beside", naming(gone)),
        situationDraft("other", {
          ...naming(absent),
          severity: { label: "minor", source: "derived" },
        }),
      ];
      await writeSituations(t.sql, SOURCE, drafts, new Date().toISOString());
      const restored = await backup();
      await start(restored.ctx);
      return restored;
    }
    /** What any table still says of them, but for the row that says that the record is erased. */
    async function saying(sql: TestInstance["sql"]) {
      const tables = await sql<{ name: string }[]>`
        SELECT relname AS name FROM pg_class
         WHERE relnamespace = 'conditions'::regnamespace AND relkind = 'r'`;
      const found: string[] = [];
      for (const { name } of tables) {
        const rows = await sql`
          SELECT 1 FROM ${sql(`conditions.${name}`)} r WHERE to_jsonb(r)::text ~ 'zz(gone|words|absent)'
             AND NOT (to_jsonb(r) @> ${sql.json({ id: gone, tombstone_reason: "rights_revoked" })}
                      AND to_jsonb(r)::text !~ 'zzwords')`;
        if (rows.length > 0) found.push(name);
      }
      return found;
    }

    it("removes them with the word that they were, and the record of it says how many alone", async () => {
      const { sql, operations } = await restoredWith();
      expect(await saying(sql)).not.toEqual([]);
      const decision = await operations.repeatErasures([gone, absent], WHO);
      expect(decision).toMatchObject({ outcome: "restricted", review: { records: 2 } });
      expect(decision.revision).toBeGreaterThan(decision.baseRevision);
      // At once, while it is held: also out of what only refers to them, and to one it does not hold.
      expect(await saying(sql)).toEqual([]);
      const [kept] = await sql<{ statement: string | null }[]>`
        SELECT max(statement_hash) AS statement FROM conditions.federation_tombstone`;
      expect(kept?.statement).toMatch(/^[0-9a-f]{64}$/);
      const again = await operations.repeatErasures([gone, absent], WHO);
      expect(again.revision).toBe(decision.revision);
      for (const strange of ["zzgone", "oc:observation:x:1", "oc:event:x:1"]) {
        await expect(operations.repeatErasures([gone, strange], WHO)).rejects.toThrow(
          /by its full id/,
        );
      }
    }, 60_000);

    it("lets one come back whose erasure was lifted since, without a federation service", async () => {
      const { sql, operations, instance } = await restoredWith();
      await operations.repeatErasures([gone, absent], WHO);
      const lift = (...ids: string[]) =>
        instance("setup", "lift", ...ids, "--reason", "a mistake", "--actor", "someone");
      expect((await lift()).code).toBe(2);
      expect((await lift(gone, absent)).code).toBe(2);
      expect(await lift(gone)).toEqual({
        code: 0,
        said: expect.stringMatching(/^Lifted at revision \d+: it comes back with the next poll/),
      });
      const kept = await standingErasures(sql);
      expect([kept.names(gone), kept.names(absent)]).toEqual([false, true]);
      // As an erasure, it is on record without saying whom it was about.
      const { revision, decisions } = await operations.status();
      expect(decisions[0]).toMatchObject({
        action: "lift",
        actor: expect.stringContaining("someone"),
        reason: "a mistake",
        outcome: "committed",
        revision,
      });
      expect(JSON.stringify(decisions)).not.toContain("zzgone");
      expect(await lift(gone)).toMatchObject({ code: 1, said: "No erasure of it stands here." });
      expect((await operations.status()).revision).toBe(revision);
    }, 60_000);

    it("serves nothing of them from the moment it goes on, though it knows their digests alone", async () => {
      const { sql, operations } = await restoredWith();
      for (const id of [gone, absent]) await recordErasure(sql, id, new Date().toISOString());
      // What whoever waits for the instance reads first is what this sees.
      await sql.unsafe(`
        CREATE FUNCTION conditions.look() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          IF EXISTS (SELECT FROM conditions.situation WHERE id = '${gone}' AND tombstoned_at IS NULL)
             OR EXISTS (SELECT FROM conditions.record_relation) THEN RAISE 'it is served again'; END IF;
          RETURN NEW; END $$;
        CREATE TRIGGER look BEFORE UPDATE ON conditions.instance_recovery
          FOR EACH ROW EXECUTE FUNCTION conditions.look()`);
      await operations.resume({ ...WHO, ...CONFIRMED });
      expect(await isInstanceHeld(sql)).toBe(false);
      expect(await saying(sql)).toEqual([]);
    }, 60_000);

    it("stays held while they cannot be removed, and goes on once they can", async () => {
      const { sql, operations } = await restoredWith();
      for (const id of [gone, absent]) await recordErasure(sql, id, new Date().toISOString());
      await sql.unsafe(`
        CREATE FUNCTION conditions.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          RAISE 'the disk is full'; END $$;
        CREATE TRIGGER refuse BEFORE UPDATE ON conditions.situation
          FOR EACH ROW EXECUTE FUNCTION conditions.refuse()`);
      await expect(operations.resume({ ...WHO, ...CONFIRMED })).rejects.toThrow(
        /could not be removed .* stays held: the disk is full/,
      );
      expect(await isInstanceHeld(sql)).toBe(true);
      await sql`DROP TRIGGER refuse ON conditions.situation`;
      await operations.resume({ ...WHO, ...CONFIRMED });
      expect(await saying(sql)).toEqual([]);
    }, 60_000);
  });
});

describe("a database that was rolled back in place", () => {
  const mark = () => join(env["OPENCONDITIONS_STATE_DIR"] as string, "database-mark-primary.json");
  /** Lets a process note how far the database got, and waits until it has. */
  async function noted() {
    databaseMarker(t.sql, { role: "primary", instanceId: INSTANCE, env })(
      await readInstanceRevision(t.sql),
    );
    await expect.poll(() => readFile(mark(), "utf8").catch(() => undefined)).toBeDefined();
    return JSON.parse(await readFile(mark(), "utf8"));
  }

  it("has every denial and erasure marked by the next renewal, not a minute later", async () => {
    await start(t.ctx);
    const renewed = databaseMarker(t.sql, { role: "primary", instanceId: INSTANCE, env });
    const marked = async () =>
      JSON.parse(await readFile(mark(), "utf8").catch(() => "{}")).revision as number | undefined;
    const renew = async () => {
      const now = await readInstanceRevision(t.sql);
      renewed(now);
      return now.revision;
    };
    const first = await renew();
    await expect.poll(marked).toBe(first);
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
    const denied = await renew();
    expect(denied).toBeGreaterThan(first);
    await expect.poll(marked).toBe(denied);
    const id = "oc:situation:de-autobahn-events:1";
    await eraseRecord(
      t.sql,
      { class: "situation", id },
      { registry: productionRegistry(), instanceId: INSTANCE, now: new Date().toISOString() },
    );
    const erased = await renew();
    expect(erased).toBeGreaterThan(denied);
    await expect.poll(marked).toBe(erased);
  }, 60_000);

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
    // Nothing in the database says that this history is another one than peers read.
    const now = new Date().toISOString();
    const before = await ensureJournalEpoch(t.sql, { now });
    expect(before.started).toBe(false);
    const { view } = await start(t.ctx);
    expect(view.held).toBe(true);
    const after = await ensureJournalEpoch(t.sql, { now });
    expect(after).toMatchObject({ started: true, reason: "requested" });
    expect(after.epoch).not.toBe(before.epoch);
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
