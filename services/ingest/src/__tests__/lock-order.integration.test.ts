import postgres from "postgres";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { denySources } from "../acquisition/deny.js";
import { readApprovals } from "../acquisition/stored.js";
import { claimRole } from "../authority/lease.js";
import { moveRole } from "../authority/lock-order.js";
import { admitOperatorIn, holdPermit } from "../authority/permit.js";
import { admit } from "../authority/work.js";
import { removeUnselected } from "../capacity/selection-cleanup.js";
import { readRoleView } from "../instance/view.js";
import { type TestInstance, testInstance } from "./helpers/instance.js";
import { registry } from "./helpers/situations.js";

/** Who takes rows of `conditions.source` and the approvals takes the approvals first (`lock-order.ts`). */
const IRVE = "fr-irve-charging";
const WHO = { actor: "test", reason: "order" };

let t: TestInstance;
let other: postgres.Sql;
beforeEach(async () => {
  t = await testInstance();
  other = postgres(t.db.url, { max: 4, onnotice: () => {} });
  await t.approve(IRVE);
}, 60_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await other?.end();
  await t?.close();
}, 30_000);

const untilWaiting = (n: number) =>
  expect
    .poll(
      async () =>
        (
          await other`SELECT 1 FROM pg_stat_activity
                       WHERE datname = current_database() AND wait_event_type = 'Lock'`
        ).length,
      { timeout: 10_000, interval: 5 },
    )
    .toBe(n);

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

it("a change is applied while a request of an operator's command is checked", async () => {
  const feed = (await readRoleView(t.ctx, "primary")).plan.bulk.find(({ id }) => id === IRVE)!;
  const owner = await claimRole(t.sql, { role: "operator", holder: "test", compatibility: "c" });
  const admission = await admit(
    { owner: owner!, assured: true, signal: new AbortController().signal, store: t.sql },
    (tx, by, options) =>
      admitOperatorIn(
        tx,
        by,
        { feed, at: new Date().toISOString(), instanceId: t.ctx.instanceId },
        options,
      ),
  );
  if (!("permit" in admission)) throw new Error(admission.refused.reason);
  const release = await holding((tx) => moveRole(tx as never, "operator"));
  const checked = t.sql.begin((tx) => holdPermit(tx, admission.permit, "share"));
  await untilWaiting(1);
  const change = { feeds: { [IRVE]: { cadence: { status: 900 } } } };
  expect(await t.apply(change)).toMatchObject({ outcome: "committed" });
  await release();
  await checked;
}, 60_000);

it("a denial passes the cleanup of what is not selected", async () => {
  const { sql } = t;
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const nothing = { properties: [], components: false, situations: false, history: false };
  await sql`UPDATE conditions.source SET pending_removal = ${sql.json(nothing)} WHERE id = ${IRVE}`;
  const approvals = await readApprovals(sql);
  const release = await holding(
    (tx) => tx`SELECT pg_advisory_xact_lock(hashtext('conditions.raw_purge'))`,
  );
  const denial = denySources(sql, t.ctx.instanceId, { ...WHO, ids: [IRVE], uses: ["display"] });
  await untilWaiting(1);
  const cleanup = removeUnselected(
    sql,
    { approvals },
    { registry, instanceId: t.ctx.instanceId, now: () => new Date().toISOString() },
  );
  await untilWaiting(2);
  await release();
  expect((await denial).denied).toEqual([IRVE]);
  // Its approval ended meanwhile: the cleanup waits for the next one.
  expect(await cleanup).toBe("superseded");
  expect(error).not.toHaveBeenCalled();
}, 60_000);
