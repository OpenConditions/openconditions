import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readAs, readBy } from "../acquisition/execution.js";
import { guardEffects, NOTHING_PUBLISHED } from "../authority/permit.js";
import { beginTransfer, spentBy } from "../authority/spent.js";
import { estimateCapacity } from "../capacity/estimate.js";
import { readMeasured, readPollCosts } from "../capacity/measured.js";
import { pollSpace } from "../capacity/poll.js";
import { recurringCosts } from "../capacity/recurring.js";
import { coldBytes } from "../capacity/sizing.js";
import { qualifications } from "../capacity/trials.js";
import { laneLayout } from "../importers/lanes.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { capacityLines } from "../ops/capacity-text.js";
import { approveFeed, endAttempts, openAttempt } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { FLOW, flowFeed } from "./helpers/flow-poll.js";
import { testStorage } from "./helpers/storage.js";

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase({ pool: { max: 5 } });
  await db.sql`INSERT INTO conditions.instance_state (revision,capacity)
    VALUES (1,'{"databaseBytes":100000000000,"downloadPerDay":144000}')
    ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
});
afterEach(() => db.close());

// Hold both roles between their real acquisition claim and publication. Only the transport and rows
// are synthetic, so the byte boundary stays exact even if PostgreSQL changes its WAL format.
async function claim(
  feed: CatalogFeed,
  bytes: number | Record<string, number>,
  role: "primary" | "heavy" = "primary",
) {
  const { sql } = db;
  await approveFeed(sql, feed, role);
  const permit = await openAttempt(sql, feed, undefined, { cadenceSec: feed.cadenceSec }, role);
  const space = await pollSpace(await testStorage(sql, role), sql, feed, permit);
  const spent = spentBy(permit);
  const receive = (size: number) => {
    spent.storage!.dispatch();
    spent.requests++;
    spent.receivedBytes += size;
  };
  if (typeof bytes === "number") receive(bytes);
  else {
    for (const [name, size] of Object.entries(bytes)) {
      const complete = beginTransfer(spent, feed, name);
      receive(size);
      complete();
    }
  }
  const publish = async (outcome: "changed" | "validated_unchanged" = "changed") => {
    try {
      await sql.begin(async (tx) => {
        await spent.storage!.hold(tx);
        const [start] = await tx<
          { lsn: string }[]
        >`SELECT pg_current_wal_insert_lsn()::text AS lsn`;
        spent.walFrom = start!.lsn;
        const terminal = {
          ...NOTHING_PUBLISHED,
          outcome,
          published: outcome === "changed",
          networkValidated: true,
          error: null,
          durationMs: 1,
        };
        await spent.storage!.finish(tx, terminal, true);
        await guardEffects(tx, permit, terminal);
      });
    } catch (error) {
      await sql.begin((tx) =>
        guardEffects(tx, permit, {
          ...NOTHING_PUBLISHED,
          outcome: "held",
          error: String(error),
          durationMs: 1,
        }),
      );
      throw error;
    } finally {
      await space.release();
    }
  };
  return { publish, spent, receive, space, permit };
}

const trialOf = async (id: string) => (await qualifications(db.sql, [id])).get(id);

it("holds back a genuinely unexpected large decode and measures it with the next poll", async () => {
  const ordinary = repoFeed("fi-digitraffic-events");
  const poll = await claim(ordinary, 100);
  try {
    await expect(poll.space.room({ bytes: 16 * 1024 * 1024, large: true })).rejects.toThrow(
      "unexpected large payload",
    );
  } finally {
    await poll.space.release();
    await endAttempts(db.sql, ordinary.id);
  }
  // Its next poll is a trial with the bounds of one, and needs nobody to allow it.
  expect(await trialOf(ordinary.id)).toMatchObject({ state: "required", failures: 0 });
  const next = await claim(ordinary, 100);
  expect(next.space).toMatchObject({ trial: true, limits: { requests: 512 } });
  await next.publish();
  expect(await trialOf(ordinary.id)).toMatchObject({ state: "qualified" });
});

it("takes no bare 304 for the measurement of a new reader, and asks for a body the next time", async () => {
  const feed = flowFeed();
  await (await claim(feed, 60)).publish();
  const reader = readBy(feed, "replacement");
  const first = await claim(reader, 0);
  // Another reader has to decode what it holds, so it may hear that nothing changed.
  expect(first.spent.storage!.forceBody).toBe(false);
  await first.publish("validated_unchanged");
  expect(await trialOf(FLOW)).toMatchObject({ state: "failed", failures: 1, unfinished: false });
  await db.sql`UPDATE conditions.storage_qualification SET retry_at = now()`;
  const next = await claim(reader, 60);
  expect(next.spent.storage!.forceBody).toBe(true);
  await next.publish();
  expect(await trialOf(FLOW)).toMatchObject({ state: "qualified", failures: 0 });
});

it("prices a feed at its approved intervals before its next poll, and counts the others as they are", async () => {
  const feed = repoFeed("fr-irve-charging");
  const slower = withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status: 900 } });
  await syncSources(db.sql, [slower]);
  // 96 polls at 1,000 bytes leave room for another 48,000 bytes a day.
  await (await claim(slower, 1000)).publish();
  const other = (id: string) => {
    const main = { ...flowFeed().endpoints["main"]!, cadenceSec: 3600 };
    return { ...flowFeed(), id, cadenceSec: 3600, endpoints: { main } };
  };
  await (await claim(other("nl-small-flow"), 1900)).publish();
  // Asked for every ten minutes it takes half as much again, and the same flow no longer fits.
  await syncSources(db.sql, [feed]);
  await approveFeed(db.sql, feed);
  await expect((await claim(other("nl-next-flow"), 1900)).publish()).rejects.toThrow(
    /more than the limit of 144 kB/,
  );
});

it("never stops closures for what another feed takes, and holds that feed alone", async () => {
  const { sql } = db;
  const events = repoFeed("fi-digitraffic-events");
  const parking = repoFeed("lu-cita-parking");
  const flow = flowFeed();
  await syncSources(sql, [events, parking, flow]);
  for (const src of [events, parking, flow]) await (await claim(src, 30)).publish();
  // One answer a thousand times as large as usual, two hours ago.
  await sql`UPDATE conditions.source_poll_attempt
    SET received_bytes = 200_000, attempted_at = now() - interval '2 hours' WHERE source = ${FLOW}`;
  await expect(claim(flow, 60)).rejects.toThrow(
    /last 24 hours took 200 kB of downloads, and the limit is 144 kB/,
  );
  await endAttempts(sql, FLOW);
  // Neither the warnings nor the small feed beside it pay for that.
  await (await claim(events, 60)).publish();
  await (await claim(parking, 60)).publish();
  // It counts for a day, and not as if every poll had brought as much.
  await sql`UPDATE conditions.source_poll_attempt
    SET attempted_at = attempted_at - interval '23 hours' WHERE source = ${FLOW}`;
  await (await claim(flow, 60)).publish();
  // Closures go on even where they alone are past the limit.
  await sql`UPDATE conditions.source_poll_attempt SET received_bytes = 500_000 WHERE source = ${events.id}`;
  await (await claim(events, 60)).publish();
});

it("charges ordinary requests and retries once before measuring a second feed, and releases paused work", async () => {
  const { sql } = db;
  const ordinary = repoFeed("lu-cita-parking");
  await syncSources(sql, [ordinary]);
  const poll = await claim(ordinary, 260);
  poll.receive(20);
  poll.receive(20);
  await poll.publish();
  const prior = (await readPollCosts(sql, [ordinary.id])).get(ordinary.id)!;
  expect(prior.requests?.high).toBe(3);
  expect(recurringCosts(ordinary.cadenceSec, prior).downloads?.high).toBe(86400);
  expect(await sql`SELECT 1 FROM conditions.storage_qualification`).toHaveLength(0);
  const measured = await claim(flowFeed(), 60);
  await expect(measured.publish()).rejects.toThrow(
    "its trial measured 86.4 kB of downloads a day. With everything else that makes 173 kB, 28.8 kB more than the limit of 144 kB",
  );
  expect(await trialOf(FLOW)).toMatchObject({ state: "over_limit", failures: 0 });
  // It stands still without another request, and the ordinary feed goes on.
  await expect(claim(flowFeed(), 60)).rejects.toThrow("its trial measured");
  await endAttempts(sql, FLOW);
  await (await claim(ordinary, 300)).publish();
  // Once something else makes room it goes on by what it measured, without another trial.
  await sql`UPDATE conditions.source_approval SET blocked='paused' WHERE source_id=${ordinary.id}`;
  const next = await claim(flowFeed(), 60);
  expect(next.space.trial).toBe(false);
  await next.publish();
  expect(await trialOf(FLOW)).toMatchObject({ state: "qualified" });
});

it("does not count a feed that stands still at a limit against the next one", async () => {
  const large = { ...flowFeed(), id: "nl-large-flow" };
  await expect((await claim(large, 5000)).publish()).rejects.toThrow("more than the limit");
  await (await claim(flowFeed(), 60)).publish();
  expect([(await trialOf(large.id))?.state, (await trialOf(FLOW))?.state]).toEqual([
    "over_limit",
    "qualified",
  ]);
});

it("lets only one role in when what is left of a limit fits either trial", async () => {
  const first = await claim(flowFeed(), 60);
  const second = await claim({ ...flowFeed(), id: "nl-other-flow" }, 60, "heavy");
  const results = await Promise.allSettled([first.publish(), second.publish()]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")?.reason.message).toMatch(
    /more than the limit/,
  );
  const states = [await trialOf(FLOW), await trialOf("nl-other-flow")].map((t) => t?.state);
  expect(states.sort()).toEqual(["over_limit", "qualified"]);
  expect(await db.sql`SELECT 1 FROM conditions.storage_reservation`).toHaveLength(0);
});

it("keeps the cold transfer for recovery but charges a station table at its own cadence", async () => {
  const feed = repoFeed("fi-fintraffic-flow");
  const poll = await claim(feed, 100);
  const complete = beginTransfer(poll.spent, feed, "sites");
  poll.receive(900);
  complete();
  await poll.publish();
  const usage = (await readPollCosts(db.sql, [feed.id])).get(feed.id)!;
  expect(usage.receivedBytes?.high).toBe(1000);
  expect(recurringCosts(feed.cadenceSec, usage).downloads?.high).toBe(32400);
  expect(coldBytes((await trialOf(feed.id))!.sample!)).toBe(1000);
});

it("counts failed, partial and held work including rolled-back WAL, and ages it out", async () => {
  const { sql } = db;
  const ordinary = repoFeed("lu-cita-parking");
  await syncSources(sql, [ordinary]);
  await approveFeed(sql, ordinary);
  await sql`INSERT INTO conditions.source_poll_attempt
      (source,attempted_at,outcome,network_validated,cadence_sec,requests,received_bytes,wal_bytes)
    VALUES (${ordinary.id},now(),'held',false,300,0,0,null),
           (${ordinary.id},now(),'held',false,300,2,200,501),
           (${ordinary.id},now(),'partial',true,300,2,210,502),
           (${ordinary.id},now(),'failed',false,300,3,220,500)`;
  const costs = async () => (await readPollCosts(sql, [ordinary.id])).get(ordinary.id)!;
  expect(await costs()).toMatchObject({
    polls: 3,
    receivedBytes: { high: 220 },
    walBytes: { high: 502 },
  });
  await expect((await claim(flowFeed(), 60)).publish()).rejects.toThrow("more than the limit");
  await sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${ordinary.id}`;
  expect((await costs()).polls).toBe(0);
  await (await claim(flowFeed(), 60)).publish();
});

it("reprices IRVE once per endpoint in preview and admission through both changes in the fastest role", async () => {
  const { sql } = db;
  const feed = repoFeed("fr-irve-charging");
  const daily = withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status: 86_400 } });
  const bodies = { main: 100_000, status: 1000, tariffs: 10_000 };
  await syncSources(sql, [daily]);
  await (await claim(daily, bodies)).publish();

  const preview = async (before: CatalogFeed, after: CatalogFeed) =>
    estimateCapacity([after], new Map([[feed.id, before]]), await readMeasured(sql, [feed.id]), {
      registry: productionRegistry(),
      lanes: laneLayout(2048),
      capacity: {},
      hourlyDays: 35,
    });
  const faster = await preview(daily, feed);
  expect(faster.totals.requestsPerDay.high).toBe(146);
  expect(faster.totals.downloadPerDay.high).toBe(254_000);
  expect(capacityLines(faster, { feeds: true }).join("\n")).toContain("254 kB");
  await syncSources(sql, [feed]);
  await approveFeed(sql, feed);
  await (await claim(feed, { status: 0 })).publish("validated_unchanged");
  expect((await preview(feed, daily)).totals.downloadPerDay.high).toBe(111_000);
  // The history may close: the trial still knows what each file takes.
  await sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  expect((await preview(daily, feed)).totals.downloadPerDay.high).toBe(254_000);
});

it("keeps what each endpoint takes through a new reader and a moved one, but never another account's", async () => {
  const { sql } = db;
  const feed = repoFeed("fr-irve-charging");
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000}'`;
  const bytesOf = async () =>
    Object.fromEntries(
      Object.entries((await trialOf(feed.id))!.sample!.transfers.byRole).map(([role, part]) => [
        role,
        part.bytes,
      ]),
    );
  const aged = () =>
    sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  await (await claim(feed, { main: 100_000, status: 1000, tariffs: 10_000 })).publish();
  await aged();
  // A new reader decodes both daily files from memory.
  const corrected = readBy(feed, "corrected");
  await (await claim(corrected, { status: 900 })).publish();
  expect(await bytesOf()).toEqual({ main: 100_000, status: 900, tariffs: 10_000 });
  const status = { ...feed.endpoints["status"]!, url: "https://example.org/status" };
  const moved = { ...feed, endpoints: { ...feed.endpoints, status } };
  await aged();
  await (await claim(moved, { status: 100 })).publish();
  expect(await bytesOf()).toEqual({ main: 100_000, status: 100, tariffs: 10_000 });
  await (
    await claim(readAs(feed, { publisher: 2 }), { main: 300, status: 50, tariffs: 100 })
  ).publish();
  expect(await bytesOf()).toEqual({ main: 300, status: 50, tariffs: 100 });
});

it("counts what a failed first trial fetched for the reader that decodes it from memory", async () => {
  const { sql } = db;
  const feed = repoFeed("fr-irve-charging");
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000}'`;
  const first = await claim(readBy(feed, "broken"), {
    main: 100_000,
    status: 1000,
    tariffs: 10_000,
  });
  await first.publish("validated_unchanged");
  await (await claim(readBy(feed, "corrected"), { status: 1000 })).publish();
  const { transfers } = (await trialOf(feed.id))!.sample!;
  expect(coldBytes({ transfers })).toBe(111_000);
});

it("holds only the feed whose transfers nobody counts while a download limit is declared", async () => {
  const feed = repoFeed("fr-irve-charging");
  const next = await claim(feed, { main: 100, status: 10, tariffs: 25 });
  next.spent.unmeasured = true;
  await next.publish();
  await expect(claim(feed, { status: 0 })).rejects.toThrow("cannot be checked: the client");
  await (await claim(repoFeed("lu-cita-parking"), 10)).publish();
});
