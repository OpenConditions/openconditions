import { afterEach, expect, it } from "vitest";
import { shownDecision, statusSchema } from "../admin/contract.js";
import { readRoleView } from "../instance/view.js";
import { statusLines } from "../ops/instance-text.js";
import { admitWork, testAuthority } from "./helpers/authority.js";
import { IRVE, MINETUR, type TestInstance, testInstance, WHO } from "./helpers/instance.js";

let t: TestInstance;
afterEach(async () => await t?.close());

it("distinguishes draining work after denial and lease expiry before cleanup", async () => {
  t = await testInstance();
  await t.apply({ feeds: { [IRVE]: {}, [MINETUR]: { role: "heavy" } } });
  for (const role of ["primary", "heavy"] as const) {
    const [feed] = (await readRoleView(t.ctx, role)).plan.bulk;
    expect(
      await admitWork(await testAuthority(t.sql, role), {
        feed: feed!,
        purpose: "poll",
        at: new Date().toISOString(),
      }),
    ).toHaveProperty("permit");
  }
  expect((await t.operations.status()).feeds.map((f) => f.running?.current)).toEqual([true, true]);
  await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
  await t.sql`UPDATE conditions.ingest_role_lease SET expires_at=now()-interval '1 second' WHERE role='heavy'`;
  const status = await t.operations.status();
  const response = statusSchema.parse({
    ...status,
    decisions: status.decisions.map(shownDecision),
  });
  expect(response.feeds.map((f) => f.running?.current)).toEqual([false, false]);
  expect(statusLines(status).filter((line) => line.includes("ends without effect"))).toHaveLength(
    2,
  );
});

it("names the work on past readings that was missed more than once, until it is done", async () => {
  t = await testInstance();
  const status = async () => {
    const read = await t.operations.status();
    const { overdue } = statusSchema.parse({
      ...read,
      decisions: read.decisions.map(shownDecision),
    });
    return { overdue, lines: statusLines(read).filter((line) => line.includes("overdue")) };
  };
  expect(await status()).toEqual({ overdue: undefined, lines: [] });
  const closedUntil = (hoursAgo: number) => t.sql`
    INSERT INTO conditions.observation_rollup_progress (period, finalized_before)
    VALUES ('hourly', date_trunc('hour', now(), 'UTC') - make_interval(hours => ${hoursAgo}))
    ON CONFLICT (period) DO UPDATE SET finalized_before = excluded.finalized_before`;
  await closedUntil(30);
  const since = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 23 * 3_600_000);
  expect(await status()).toEqual({
    overdue: [{ work: "hourly_summaries", since: since.toISOString() }],
    lines: [
      `  overdue      past readings are not summarised by the hour, due since ${since.toISOString()}`,
    ],
  });
  await closedUntil(6);
  expect(await status()).toEqual({ overdue: undefined, lines: [] });
});

it("prefers an authorized cell over one still draining from an earlier approval", async () => {
  t = await testInstance();
  await t.approve(IRVE);
  const [feed] = (await readRoleView(t.ctx, "primary")).plan.bulk;
  const authority = await testAuthority(t.sql);
  const ask = (scope: string, at: string) =>
    admitWork(authority, { feed: feed!, purpose: "cell", scope, at });
  expect(await ask("cell:one", "2026-01-01T10:00:00Z")).toHaveProperty("permit");
  await t.sql`UPDATE conditions.source_approval SET epoch=epoch+1 WHERE source_id=${IRVE}`;
  expect((await t.operations.status()).feeds[0]?.running?.current).toBe(false);
  expect(await ask("cell:two", "2026-01-01T10:01:00Z")).toHaveProperty("permit");
  expect((await t.operations.status()).feeds[0]?.running).toMatchObject({
    current: true,
    since: "2026-01-01T10:01:00.000Z",
  });
});
