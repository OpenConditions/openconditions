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
  return { publish, spent, receive, space };
}

it("blocks a genuinely unexpected large decode and keeps its claim across retries", async () => {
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
  expect(await db.sql`SELECT sample FROM conditions.storage_qualification`).toEqual([
    { sample: null },
  ]);
  await expect(claim(ordinary, 100)).rejects.toThrow("qualification failed");
});

it("refuses a bare 304 as a new reader's qualification even with compatible transfer evidence", async () => {
  const feed = flowFeed();
  await (await claim(feed, 60)).publish();
  const changed = await claim(readBy(feed, "replacement"), 0);
  expect(changed.spent.storage!.forceBody).toBe(false);
  await expect(changed.publish("validated_unchanged")).rejects.toThrow(
    "complete, measured publication",
  );
  await expect(claim(readBy(feed, "replacement"), 60)).rejects.toThrow("qualification failed");
});

it("prices an approved faster schedule before its next poll and when admitting another feed", async () => {
  const feed = repoFeed("fr-irve-charging");
  const slower = withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status: 900 } });
  await syncSources(db.sql, [slower]);
  // 96 polls at 1,200 bytes fit the daily allowance. 144 do not.
  await (await claim(slower, 1200)).publish();
  // Only the qualification still has the peak after the history window closes.
  await db.sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  await syncSources(db.sql, [feed]);
  await approveFeed(db.sql, feed);
  await expect(claim(repoFeed("fi-digitraffic-events"), 1)).rejects.toThrow("daily budget");
  await expect(claim(feed, 1)).rejects.toThrow("daily budget");
  expect(
    await db.sql`SELECT 1 FROM conditions.storage_qualification WHERE sample IS NOT NULL`,
  ).toHaveLength(1);
});

it("charges ordinary requests and retries once before qualifying a second feed, and releases paused work", async () => {
  const { sql } = db;
  const ordinary = repoFeed("fi-digitraffic-events");
  const poll = await claim(ordinary, 80);
  poll.receive(20);
  poll.receive(20);
  await poll.publish();
  const prior = (await readPollCosts(sql, [ordinary.id])).get(ordinary.id)!;
  expect(prior.requests?.high).toBe(3);
  expect(recurringCosts(ordinary.cadenceSec, prior).downloads?.high).toBe(86400);
  expect(await sql`SELECT 1 FROM conditions.storage_qualification`).toHaveLength(0);
  await expect((await claim(flowFeed(), 60)).publish()).rejects.toThrow("daily budget");
  expect(
    await sql`SELECT 1 FROM conditions.storage_qualification WHERE sample IS NOT NULL`,
  ).toHaveLength(0);
  // Only the 60 bytes actually transferred by the failed trial are still due. The ordinary poll fits.
  await (await claim(ordinary, 120)).publish();
  await sql`UPDATE conditions.source_approval SET blocked='paused' WHERE source_id=${ordinary.id}`;
  await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${FLOW}`;
  await (await claim(flowFeed(), 60)).publish();
  expect(
    await sql`SELECT 1 FROM conditions.storage_qualification WHERE sample IS NOT NULL`,
  ).toHaveLength(1);
});

it("allows only one role to qualify when the remaining budget fits either trial", async () => {
  const first = await claim(flowFeed(), 60);
  const second = await claim({ ...flowFeed(), id: "nl-other-flow" }, 60, "heavy");
  const results = await Promise.allSettled([first.publish(), second.publish()]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")?.reason.message).toMatch(
    /daily budget/,
  );
  expect(
    await db.sql`SELECT 1 FROM conditions.storage_qualification WHERE sample IS NOT NULL`,
  ).toHaveLength(1);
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
  expect(
    await db.sql`SELECT sample->>'coldBytes' AS bytes FROM conditions.storage_qualification`,
  ).toEqual([{ bytes: "1000" }]);
});

it("counts failed, partial and held work including rolled-back WAL, and ages it out", async () => {
  const { sql } = db;
  const ordinary = repoFeed("fi-digitraffic-events");
  await approveFeed(sql, ordinary);
  await sql`INSERT INTO conditions.source_poll_attempt
      (source,attempted_at,outcome,network_validated,cadence_sec,requests,received_bytes,wal_bytes)
    VALUES (${ordinary.id},now(),'held',false,120,0,0,null),
           (${ordinary.id},now(),'held',false,120,2,100,501),
           (${ordinary.id},now(),'partial',true,120,2,110,502),
           (${ordinary.id},now(),'failed',false,120,3,120,500)`;
  const costs = async () => (await readPollCosts(sql, [ordinary.id])).get(ordinary.id)!;
  expect(await costs()).toMatchObject({
    polls: 3,
    receivedBytes: { high: 120 },
    walBytes: { high: 502 },
  });
  await expect((await claim(flowFeed(), 60)).publish()).rejects.toThrow("daily budget");
  await sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${ordinary.id}`;
  expect((await costs()).polls).toBe(0);
  await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${FLOW}`;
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
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000,"downloadPerDay":254000}'`;
  await syncSources(sql, [feed]);
  await (await claim(feed, { status: 0 })).publish("validated_unchanged");
  expect((await preview(feed, daily)).totals.downloadPerDay.high).toBe(111_000);
  await syncSources(sql, [daily]);
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000,"downloadPerDay":111000}'`;
  await (await claim(daily, bodies)).publish();
  await sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  expect((await preview(daily, feed)).totals.downloadPerDay.high).toBe(254_000);
  await (await claim(daily, { main: 0, status: 0, tariffs: 0 })).publish("validated_unchanged");
  await syncSources(sql, [feed]);
  await expect(claim(feed, { status: 0 })).rejects.toThrow("daily budget");
});

it("replaces only the moved endpoint's peak and still charges both retained bodies after pruning", async () => {
  const { sql } = db;
  const feed = repoFeed("fr-irve-charging");
  const status = { ...feed.endpoints["status"]!, url: "https://example.org/status" };
  const moved = { ...feed, endpoints: { ...feed.endpoints, status } };
  await (await claim(feed, { main: 10_000, status: 800, tariffs: 2500 })).publish();
  await sql`UPDATE conditions.source_approval SET epoch=epoch+1 WHERE source_id=${feed.id}`;
  // The new status fits at 144 x 100 plus both daily files. Its predecessor would not.
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000,"downloadPerDay":26900}'`;
  await (await claim(moved, { status: 100 })).publish();
  await sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  await (await claim(moved, { main: 0, status: 0, tariffs: 0 })).publish("validated_unchanged");
  const larger = await claim(moved, { main: 10_001, status: 0, tariffs: 0 });
  await expect(larger.publish()).rejects.toThrow("daily budget");
});

it("prices retained daily files after a failed trial, in the preview and in admission, but never another account's", async () => {
  const { sql } = db;
  const feed = repoFeed("fr-irve-charging");
  const limit = (downloadPerDay: number) =>
    sql`UPDATE conditions.instance_state SET capacity=${sql.json({ databaseBytes: 100_000_000_000, downloadPerDay })}`;
  const preview = async (src: CatalogFeed) =>
    estimateCapacity([src], new Map([[feed.id, src]]), await readMeasured(sql, [feed.id]), {
      registry: productionRegistry(),
      lanes: laneLayout(2048),
      capacity: { downloadPerDay: 200_000 },
      hourlyDays: 35,
    });
  const aged = () =>
    sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  await limit(254_000);
  await (await claim(feed, { main: 100_000, status: 1000, tariffs: 10_000 })).publish();
  const broken = readBy(feed, "broken");
  await expect((await claim(broken, {})).publish("validated_unchanged")).rejects.toThrow(
    "complete, measured publication",
  );
  await aged();
  // The trial is spent and the history gone. The daily files cost what they did.
  expect((await preview(broken)).feeds).toMatchObject([
    { qualification: "failed", downloadPerDay: { high: 254_000, basis: "measured" } },
  ]);
  const corrected = readBy(feed, "corrected");
  await (await claim(corrected, { status: 1000 })).publish();
  await aged();
  await (await claim(corrected, { main: 0, status: 0, tariffs: 0 })).publish("validated_unchanged");
  const standing = await preview(corrected);
  expect(standing.totals.downloadPerDay.high).toBe(254_000);
  expect(standing.warnings).toContainEqual(
    expect.objectContaining({ code: "may_exceed", limit: "downloadPerDay" }),
  );
  // Between the price of status alone and that of all three files.
  await limit(200_000);
  await expect(claim(corrected, { status: 0 })).rejects.toThrow("daily budget");
  await endAttempts(sql, feed.id);

  const other = readAs(feed, { publisher: 2 });
  await (await claim(other, { main: 300, status: 50, tariffs: 100 })).publish();
  await aged();
  expect((await preview(other)).totals.downloadPerDay.high).toBe(7600);
});

it("keeps the peaks of an expired measurement for the next trial", async () => {
  const { sql } = db;
  const feed = repoFeed("fr-irve-charging");
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000}'`;
  await (await claim(feed, { main: 100_000, status: 1000, tariffs: 10_000 })).publish();
  await sql`UPDATE conditions.storage_qualification SET measured_at=now()-interval '8 days'`;
  await sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  await expect(claim(feed, { status: 1000 })).rejects.toThrow("qualification failed, expired");
  await endAttempts(sql, feed.id);
  await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${feed.id}`;
  await (await claim(feed, { status: 1000 })).publish();
  expect(
    await sql`SELECT sample->'coldBytes' AS cold, sample->'transfers'->'byRole' AS roles,
      prior_sample FROM conditions.storage_qualification`,
  ).toMatchObject([
    {
      cold: 111_000,
      roles: { main: { bytes: 100_000 }, status: { bytes: 1000 }, tariffs: { bytes: 10_000 } },
      prior_sample: null,
    },
  ]);
});

it("keeps what a failed first trial transferred for the reader that decodes it from memory", async () => {
  const { sql } = db;
  const feed = repoFeed("fr-irve-charging");
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000}'`;
  const first = await claim(readBy(feed, "broken"), {
    main: 100_000,
    status: 1000,
    tariffs: 10_000,
  });
  await expect(first.publish("validated_unchanged")).rejects.toThrow("complete");
  const corrected = readBy(feed, "corrected");
  await (await claim(corrected, { status: 1000 })).publish();
  await sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  await (await claim(corrected, { main: 0, status: 0, tariffs: 0 })).publish("validated_unchanged");
  const measured = (await readMeasured(sql, [feed.id])).feeds.get(feed.id)!;
  expect(
    recurringCosts(
      feed.cadenceSec,
      measured,
      measured.qualification!.sample,
      measured.qualification!.schedule,
    ).downloads?.high,
  ).toBe(254_000);
});

it("keeps an unknown transfer from passing a download limit despite earlier measured peaks", async () => {
  const feed = repoFeed("fr-irve-charging");
  await (await claim(feed, { main: 10_000, status: 100, tariffs: 2500 })).publish();
  const next = await claim(feed, { status: 0 });
  next.spent.unmeasured = true;
  await expect(next.publish()).rejects.toThrow("transfer telemetry is missing");
  await expect(claim(feed, { status: 0 })).rejects.toThrow("transfer telemetry is missing");
});
