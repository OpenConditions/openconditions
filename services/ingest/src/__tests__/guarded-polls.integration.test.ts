import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import type { IngestRole } from "@openconditions/core/server";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { ensureObservationPartitions, retentionClasses } from "@openconditions/storage";
import type { TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { readAs, readBy, scheduleKey } from "../acquisition/execution.js";
import { type PermittedFeed, permitAcquisition } from "../acquisition/permit.js";
import { readApprovals } from "../acquisition/stored.js";
import { guardEffects, NOTHING_PUBLISHED, WorkSuperseded } from "../authority/permit.js";
import { spentBy } from "../authority/spent.js";
import { readPollCosts } from "../capacity/measured.js";
import { pollSpace } from "../capacity/poll.js";
import { recurringCosts } from "../capacity/recurring.js";
import { coldBytes } from "../capacity/sizing.js";
import { qualifications } from "../capacity/trials.js";
import { FeedJob, type FeedMemory } from "../feed-job.js";
import { FeedStatusStore } from "../feed-status.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { readRoleView } from "../instance/view.js";
import { type RunResult, runSource } from "../pipeline/run.js";
import { admitWork, approveFeed, testAuthority } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { askedAt } from "./helpers/endpoint-account.js";
import { type TestInstance, testInstance, WHO } from "./helpers/instance.js";
import { testStorage } from "./helpers/storage.js";

const feed = repoFeed("fr-irve-charging");
const day = 86_400;
const start = Date.now() - 23 * 3600_000;
const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
let db: TestDatabase;
let instance: TestInstance;

beforeEach(async () => {
  instance = await testInstance();
  db = instance.db;
  const { sql } = db;
  await ensureObservationPartitions(sql, {
    now: new Date(start),
    classes: retentionClasses(productionRegistry()),
  });
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000}'`;
});
afterEach(() => instance.close());

const qualification = async () => (await qualifications(db.sql, [feed.id])).get(feed.id);
const installedFeed = async (role: IngestRole) =>
  (await readRoleView(instance.ctx, role)).plan.bulk.find(({ id }) => id === feed.id)!;
const pacing = { feeds: { [feed.id]: { approve: false as const, options: { perMinute: 10 } } } };

function answer(role: string, national: boolean, now: string, unidentified = false) {
  const part = role === "main" ? "static" : role === "tariffs" ? "tariffs" : "dynamic";
  const csv = readFileSync(
    new URL(
      `../../../../packages/charging/src/__tests__/fixtures/irve-${part}.csv`,
      import.meta.url,
    ),
    "utf8",
  );
  if (role === "status") {
    const observed = new Date(Date.parse(now) - 60_000).toISOString();
    return Buffer.from(csv.replace(/2026-10-0[^,]+/g, observed));
  }
  if (role === "main" && unidentified) {
    // A row whose charge point has neither a national nor a local id.
    const row = csv.split("\n")[1]!.replace(/,FR\w{3}E[^,]*,[^,]*/, ",,");
    return Buffer.from(`${csv.trimEnd()}\n${row}\n`);
  }
  if (!national) return Buffer.from(csv);
  // Keep the five real sites and tariff joins. A column the reader skips gives
  // the two daily files their national decoded sizes without a large download.
  const [header, ...rows] = csv.trimEnd().split("\n");
  const prefix = `extra,${header}\n`;
  const suffix = `,${rows.join("\n,")}\n`;
  const body = Buffer.alloc(role === "main" ? 133_000_000 : 19_000_000, 120);
  body.write(prefix);
  body.write(suffix, body.length - Buffer.byteLength(suffix));
  return gzipSync(body, { level: 1 });
}

async function worker(
  src: PermittedFeed,
  role: IngestRole,
  options: {
    national?: boolean;
    /** One row of the register names no charge point. */
    unidentified?: boolean;
    failTariffs?: boolean;
    failStatus?: boolean;
    /** The publisher never ends its answer for this role. */
    stalled?: string;
    /** Aborts as the scheduler's does when the process is stopped. */
    stopping?: AbortSignal;
    /** Every file is new again: no validator matches. */
    changed?: boolean;
    installed?: boolean;
    memory?: FeedMemory;
    fetchState?: ReturnType<typeof createFetchState>;
  } = {},
) {
  const { sql } = db;
  const calls: string[] = [];
  const states: (string | undefined)[] = [];
  const fetchState = options.fetchState ?? createFetchState();
  let now = at(0);
  let result: RunResult | undefined;
  if (!options.installed) await approveFeed(sql, src, role);
  const job = new FeedJob(
    src,
    {
      sql,
      statusStore: new FeedStatusStore(),
      deps: {
        sql,
        authority: await testAuthority(sql, role),
        storage: await testStorage(sql, role),
        fetchState,
        ...(options.stopping ? { stopping: options.stopping } : {}),
        now: () => now,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: (async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const [name] = Object.entries(src.endpoints).find(([, e]) => e.url === url)!;
          const etag = new Headers(init?.headers).get("if-none-match");
          calls.push(etag ? `${name} ${etag}` : name);
          states.push((await qualification())?.state);
          if (options.stalled === name) {
            const { signal } = init!;
            return new Promise<Response>((_, reject) => {
              signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
            });
          }
          if (options.failTariffs && name === "tariffs") return new Response(null, { status: 404 });
          if (options.failStatus && name === "status") return new Response(null, { status: 404 });
          if (etag && !options.changed) return new Response(null, { status: 304 });
          return new Response(answer(name, !!options.national, now, options.unidentified), {
            headers: { etag: `"${name}"` },
          });
        }) as typeof fetch,
      },
      runSource: async (source, deps) => {
        result = await runSource(source, deps);
        return result;
      },
    },
    options.memory,
  );
  onTestFinished(() => job.stop());
  return {
    calls,
    states,
    fetchState,
    job,
    async tick(seconds: number) {
      now = at(seconds);
      result = undefined;
      await job.trigger();
      return result as RunResult | undefined;
    },
  };
}

it("claims before the first send and qualifies compressed IRVE through a national-sized decode", async () => {
  const primary = await worker(feed, "primary", { national: true });
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  expect(primary.calls).toEqual(["main", "status", "tariffs"]);
  expect(primary.states).toEqual(["running", "running", "running"]);
  const trial = await qualification();
  expect(trial?.state).toBe("qualified");
  expect(trial?.sample?.bytes).toBeLessThan(16 * 1024 * 1024);
  expect(
    await db.sql`SELECT 1 FROM conditions.feature WHERE source_id=${feed.id} AND tombstoned_at IS NULL`,
  ).toHaveLength(5);
}, 60_000);

it("qualifies IRVE although a row of its register names no charge point, and reports the row", async () => {
  const primary = await worker(feed, "primary", { unidentified: true });
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed", rejected: 1 });
  expect(await qualification()).toMatchObject({ state: "qualified", generation: 1 });
  expect(
    await db.sql`SELECT 1 FROM conditions.feature WHERE source_id=${feed.id} AND tombstoned_at IS NULL`,
  ).toHaveLength(5);
  const [status] = await db.sql`
    SELECT last_outcome,last_rejected FROM conditions.source_status WHERE source=${feed.id}`;
  expect(status).toMatchObject({ last_outcome: "changed", last_rejected: 1 });
  expect(await primary.tick(600)).toMatchObject({ outcome: "validated_unchanged" });
  expect(primary.calls.slice(3)).toEqual(['status "status"']);
}, 60_000);

it.each([900, 1800])(
  "keeps daily IRVE validators and transfer peaks after a %i second status edit",
  async (status) => {
    const primary = await worker(feed, "primary");
    expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
    const cold = (await qualification())!.sample!;
    expect(cold.transfers.byRole["main"]!.bytes).toBeGreaterThan(0);
    expect(cold.transfers.byRole["tariffs"]!.bytes).toBeGreaterThan(0);
    const edited = permitAcquisition(
      withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status } }),
    );
    await approveFeed(db.sql, edited);
    primary.job.adopt(edited);
    expect(await primary.tick(600)).toMatchObject({ notDue: true });
    expect(await primary.tick(status)).toMatchObject({ outcome: "validated_unchanged" });
    expect(primary.calls).toEqual(["main", "status", "tariffs", 'status "status"']);
    expect(primary.states.at(-1)).toBe("qualified");
    // Recreate the job with the accepted answers and validators still available.
    const next = await worker(edited, "primary", {
      memory: primary.job.retire("rescheduled"),
      fetchState: primary.fetchState,
    });
    expect(await next.tick(86_400)).toMatchObject({ outcome: "validated_unchanged" });
    expect(next.calls).toEqual(['main "main"', 'status "status"', 'tariffs "tariffs"']);
    expect(await qualification()).toMatchObject({ state: "qualified", sample: cold });
  },
  60_000,
);

it.each(["primary", "heavy"] as const)(
  "keeps the %s measurement through a rate reduction and the next status and daily 304s",
  async (role) => {
    expect(await instance.apply({ feeds: { [feed.id]: { role } } })).toMatchObject({
      outcome: "committed",
    });
    const original = await installedFeed(role);
    const first = await worker(original, role, { installed: true });
    expect(await first.tick(0)).toMatchObject({ outcome: "changed" });
    const prior = (await readApprovals(db.sql)).get(feed.id)!;
    const cold = (await qualification())!.sample!;
    const measurement = () =>
      db.sql`SELECT reading,role,measured_at,sample FROM conditions.storage_qualification
        WHERE source_id=${feed.id}`;
    const before = await measurement();
    const expected = await instance.operations.preview(pacing);
    expect(expected.blockers).toEqual([]);
    expect(expected.capacity?.feeds).toMatchObject([
      { id: feed.id, qualification: "qualified", recoveryBytes: { expected: coldBytes(cold) } },
    ]);
    expect(await instance.operations.apply({ ...WHO, change: pacing, expected })).toMatchObject({
      outcome: "committed",
    });
    const after = (await readApprovals(db.sql)).get(feed.id)!;
    expect(after).toMatchObject({
      review: prior.review,
      epoch: prior.epoch,
      generation: prior.generation + 1,
    });
    expect(after.execution).not.toBe(prior.execution);
    expect(await measurement()).toEqual(before);
    expect(await qualification()).toMatchObject({ state: "qualified", role });
    expect(await first.tick(600)).toMatchObject({ refused: { reason: "outdated" } });
    const limited = await installedFeed(role);
    first.job.adopt(limited);
    expect(await first.tick(600)).toMatchObject({ outcome: "validated_unchanged" });
    expect(first.calls).toEqual(["main", "status", "tariffs", 'status "status"']);
    expect(first.states.at(-1)).toBe("qualified");

    const restarted = await worker(await installedFeed(role), role, {
      installed: true,
      memory: first.job.retire("restart"),
      fetchState: first.fetchState,
    });
    expect(await restarted.tick(86_400)).toMatchObject({ outcome: "validated_unchanged" });
    expect(restarted.calls).toEqual(['main "main"', 'status "status"', 'tariffs "tariffs"']);
    expect(await measurement()).toEqual(before);
  },
  60_000,
);

it("fences an in-flight trial when the rate changes, and begins another at once", async () => {
  await instance.approve(feed.id);
  const src = await installedFeed("primary");
  const admitted = await admitWork(await testAuthority(db.sql), {
    feed: src,
    purpose: "poll",
    at: at(0),
  });
  if (!("permit" in admitted)) throw new Error(admitted.refused.reason);
  const { permit } = admitted;
  const space = await pollSpace(await testStorage(db.sql), db.sql, src, permit);
  try {
    expect(space.trial).toBe(true);
    const spent = spentBy(permit);
    spent.storage!.dispatch();
    spent.requests++;
    spent.receivedBytes += 100;
    expect(await instance.apply(pacing)).toMatchObject({ outcome: "committed" });
    await expect(
      db.sql.begin(async (tx) => {
        await spent.storage!.hold(tx);
        const [start] = await tx<
          { lsn: string }[]
        >`SELECT pg_current_wal_insert_lsn()::text AS lsn`;
        spent.walFrom = start!.lsn;
        const terminal = {
          ...NOTHING_PUBLISHED,
          outcome: "changed",
          published: true,
          networkValidated: true,
          error: null,
          durationMs: 1,
        };
        await spent.storage!.finish(tx, terminal, true);
        await guardEffects(tx, permit, terminal);
      }),
    ).rejects.toThrow(WorkSuperseded);
  } finally {
    await space.release();
  }
  const next = await worker(await installedFeed("primary"), "primary", { installed: true });
  expect(await next.tick(600)).toMatchObject({ outcome: "changed" });
  expect(await qualification()).toMatchObject({
    state: "qualified",
    generation: permit.generation + 1,
  });
}, 60_000);

it("measures a feed whose optional price file does not answer", async () => {
  await instance.approve(feed.id);
  const first = await worker(await installedFeed("primary"), "primary", {
    installed: true,
    failTariffs: true,
  });
  expect(await first.tick(0)).toMatchObject({ outcome: "changed" });
  expect(first.calls).toEqual(["main", "status", "tariffs"]);
  expect(await qualification()).toMatchObject({ state: "qualified", failures: 0 });
}, 60_000);

it("claims a new reader trial and measures a complete re-decode of unchanged held answers", async () => {
  const primary = await worker(feed, "primary");
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  const cold = (await qualification())!.sample!;
  const replacement = permitAcquisition(readBy(feed, "replacement"));
  await approveFeed(db.sql, replacement);
  primary.job.adopt(replacement);
  expect(await primary.tick(600)).toMatchObject({ outcome: "changed" });
  expect(primary.calls.slice(3)).toEqual(['status "status"']);
  expect(primary.states.at(-1)).toBe("running");
  // The status answered without a body. It counts as it last was, like the files that are held.
  expect(await qualification()).toMatchObject({
    state: "qualified",
    generation: 2,
    sample: { transfers: cold.transfers },
  });
}, 60_000);

it("waits through a cold worker move and restart, then qualifies without another approval", async () => {
  const primary = await worker(feed, "primary");
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  primary.job.retire("delegated");
  const before = await qualification();
  const moved = await worker(feed, "heavy");
  expect(await moved.tick(600)).toMatchObject({
    outcome: "held",
    error: expect.stringMatching(/main: no retained answer/),
  });
  expect(moved.calls).toEqual([]);
  expect(await qualification()).toEqual(before);
  moved.job.stop();

  const restarted = await worker(feed, "heavy");
  for (const seconds of [1200, 3000]) {
    expect(await restarted.tick(seconds)).toMatchObject({ outcome: "held" });
    expect(restarted.calls).toEqual([]);
    expect(await qualification()).toEqual(before);
  }
  expect(await restarted.tick(3600)).toMatchObject({ outcome: "changed" });
  expect(restarted.calls).toEqual(["main", "status", "tariffs"]);
  expect(await qualification()).toMatchObject({ state: "qualified", role: "heavy" });
  expect(await restarted.tick(4200)).toMatchObject({ outcome: "validated_unchanged" });
  expect(restarted.calls.slice(3)).toEqual(['status "status"']);
}, 60_000);

it("keeps daily IRVE costs across a reviewed status move, but sends all inputs for another account", async () => {
  const { sql } = db;
  const first = await worker(feed, "primary");
  expect(await first.tick(0)).toMatchObject({ outcome: "changed" });
  const cold = (await qualification())!.sample!;
  const main = cold.transfers.byRole["main"]!;
  const tariffs = cold.transfers.byRole["tariffs"]!;
  const status = { ...feed.endpoints["status"]!, url: "https://example.org/irve-status" };
  const moved = { ...feed, endpoints: { ...feed.endpoints, status } };
  // Reflect the approval epoch change as well as the new execution.
  await sql`UPDATE conditions.source_approval SET epoch=epoch+1 WHERE source_id=${feed.id}`;
  const next = await worker(moved, "primary", {
    memory: first.job.retire("status moved"),
    fetchState: first.fetchState,
  });
  expect(await next.tick(600)).toMatchObject({ outcome: "changed" });
  expect(next.calls).toEqual(["status"]);
  expect(next.states).toEqual(["running"]);
  const replaced = (await qualification())!.sample!;
  expect(replaced.transfers.byRole).toMatchObject({ main, tariffs });
  expect(replaced.transfers.byRole["status"]!.key).not.toBe(cold.transfers.byRole["status"]!.key);
  const status1 = replaced.transfers.byRole["status"]!.bytes;
  expect(coldBytes(replaced)).toBe(main.bytes + tariffs.bytes + status1);

  await sql`UPDATE conditions.source_poll_attempt SET attempted_at=now()-interval '8 days' WHERE source=${feed.id}`;
  // The earlier daily validators still belong to the previous reader. The
  // first 304s re-decode held bytes under the new request definition.
  expect(await next.tick(86_400)).toMatchObject({ outcome: "changed", count: 0 });
  expect(next.calls.slice(1)).toEqual(['main "main"', 'status "status"', 'tariffs "tariffs"']);
  const history = (await readPollCosts(sql, [feed.id])).get(feed.id)!;
  expect(history.receivedBytes?.high).toBe(0);
  const updated = (await qualification())!.sample!;
  const costs = recurringCosts(moved.cadenceSec, history, updated, scheduleKey(moved));
  expect(costs.downloads?.high).toBe(main.bytes + tariffs.bytes + 144 * status1);
  expect(costs.requests?.high).toBe(146);

  expect(await next.tick(172_800)).toMatchObject({ outcome: "validated_unchanged" });
  expect(next.calls.slice(4)).toEqual(['main "main"', 'status "status"', 'tariffs "tariffs"']);

  const other = await worker(permitAcquisition(readAs(moved, { publisher: 2 })), "primary", {
    memory: next.job.retire("account changed"),
    fetchState: next.fetchState,
  });
  expect(await other.tick(173_400)).toMatchObject({ outcome: "changed" });
  expect(other.calls).toEqual(["main", "status", "tariffs"]);
  const refreshed = (await qualification())!.sample!;
  for (const [name, part] of Object.entries(updated.transfers.byRole))
    expect(refreshed.transfers.byRole[name]!.key).not.toBe(part.key);
}, 60_000);

it("measures a moved feed without waiting for the optional tariff file", async () => {
  const slower = permitAcquisition(
    withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { tariffs: 2 * day } }),
  );
  const primary = await worker(slower, "primary");
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  primary.job.retire("delegated");
  // The publisher was asked for it a while ago, and nothing of that answer was kept.
  await askedAt(db.sql, slower, { tariffs: at(2400) });
  const moved = await worker(slower, "heavy");
  expect(await moved.tick(3600)).toMatchObject({ outcome: "changed" });
  expect(moved.calls).toEqual(["main", "status"]);
  expect(moved.states).toEqual(["running", "running"]);
  expect(await qualification()).toMatchObject({ state: "qualified", role: "heavy" });
  expect(await moved.tick(5400)).toMatchObject({ outcome: "validated_unchanged" });
  expect(moved.calls.slice(2)).toEqual(['status "status"']);
  expect(await moved.tick(6000)).toMatchObject({ outcome: "changed" });
  expect(moved.calls.slice(3)).toEqual(['status "status"', "tariffs"]);
  expect(
    await db.sql`SELECT 1 FROM conditions.offer WHERE source_id=${feed.id} AND tombstoned_at IS NULL`,
  ).toHaveLength(1);
}, 60_000);

it("keeps polling status when a qualified worker loses the optional tariff file", async () => {
  const primary = await worker(feed, "primary");
  expect(await primary.tick(0)).toMatchObject({ outcome: "changed" });
  primary.job.retire("restart");
  const restarted = await worker(feed, "primary", { failTariffs: true });
  expect(await restarted.tick(86_400)).toMatchObject({ outcome: "changed" });
  expect(restarted.calls).toEqual(["main", "status", "tariffs"]);
  // It is tried again soon, and the live states do not wait for it.
  expect(await restarted.tick(87_000)).toMatchObject({ outcome: "validated_unchanged" });
  expect(restarted.calls.slice(3)).toEqual(['status "status"', "tariffs"]);
  expect(await qualification()).toMatchObject({ state: "qualified", generation: 1 });
}, 60_000);

it.each([
  { answers: "unchanged files", warm: true, changed: false },
  { answers: "new files", warm: true, changed: true },
  { answers: "no retained files", warm: false, changed: false },
])(
  "goes on with the daily files until a new reader's trial can hear of live status, then measures it with $answers",
  async ({ warm, changed }) => {
    const slower = permitAcquisition(
      withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status: 2 * day } }),
    );
    const first = await worker(slower, "primary");
    expect(await first.tick(0)).toMatchObject({ outcome: "changed" });
    const replacement = permitAcquisition(readBy(slower, "replacement"));
    const next = await worker(replacement, "primary", {
      memory: first.job.retire("replaced"),
      fetchState: first.fetchState,
    });
    // Both daily files go on, though neither says how the charge points stand.
    expect(await next.tick(day)).toMatchObject({ outcome: "changed" });
    expect(next.calls).toEqual(['main "main"', 'tariffs "tariffs"']);
    expect(await qualification()).toMatchObject({ state: "required", failures: 0 });

    const memory = next.job.retire("restart");
    const restarted = await worker(replacement, "primary", {
      ...(warm ? { memory, fetchState: next.fetchState } : {}),
      changed,
    });
    // Without any of its answers it asks for all of them an hour after the last request.
    expect(await restarted.tick(warm ? 2 * day : day + 3600)).toMatchObject({
      outcome: "changed",
    });
    // The trial of a reader that decoded the files already asks for bodies.
    expect(restarted.calls).toEqual(["main", "status", "tariffs"]);
    expect(await qualification()).toMatchObject({ state: "qualified", generation: 2 });
  },
  60_000,
);

it.each(["a corrected reader", "a pause and resume"])(
  "keeps what the daily files take through a failed trial and %s",
  async (remedy) => {
    const { sql } = db;
    const first = await worker(feed, "primary");
    expect(await first.tick(0)).toMatchObject({ outcome: "changed" });
    const cold = (await qualification())!.sample!;
    const broken = permitAcquisition(readBy(feed, "broken"));
    const failing = await worker(broken, "primary", {
      memory: first.job.retire("replaced"),
      fetchState: first.fetchState,
      failStatus: true,
    });
    expect(await failing.tick(600)).toMatchObject({ outcome: "failed" });
    expect(failing.states).toEqual(["running"]);
    // What was measured before is still there, and qualifies nothing.
    expect(await qualification()).toMatchObject({ state: "failed", failures: 1, sample: cold });
    const waiting = await failing.tick(1200);
    expect(waiting).toMatchObject({ outcome: "held" });
    expect(waiting?.held).toBeUndefined();

    if (remedy === "a pause and resume")
      await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${feed.id}`;
    const src =
      remedy === "a pause and resume" ? broken : permitAcquisition(readBy(feed, "corrected"));
    const next = await worker(src, "primary", {
      memory: failing.job.retire("corrected"),
      fetchState: failing.fetchState,
    });
    // Both daily files are decoded from memory. Another reader may hear that the status is
    // unchanged, since it reads what is held anew. The same one needs a body to measure anything.
    expect(await next.tick(1800)).toMatchObject({ outcome: "changed" });
    expect(next.calls).toEqual(remedy === "a pause and resume" ? ["status"] : ['status "status"']);
    expect(await qualification()).toMatchObject({
      state: "qualified",
      generation: 3,
      sample: { transfers: cold.transfers },
    });
  },
  60_000,
);

it.each(["during the pause", "with the resume"])(
  "keeps a measurement through a pause in which the rate changed %s",
  async (when) => {
    await instance.approve(feed.id);
    const first = await worker(await installedFeed("primary"), "primary", { installed: true });
    expect(await first.tick(0)).toMatchObject({ outcome: "changed" });
    const cold = (await qualification())!.sample!;
    const set = async (settings: object) =>
      expect(
        await instance.apply({ feeds: { [feed.id]: { approve: false, ...settings } } }),
      ).toMatchObject({ outcome: "committed" });
    const slower = { options: { perMinute: 10 } };
    await set({ paused: true });
    const memory = first.job.retire("paused");
    // Its process stops as well: a resume asks a running one whether it can take the feed up.
    await instance.release("primary");
    if (when === "during the pause") await set(slower);
    await set({ paused: false, ...(when === "with the resume" ? slower : {}) });
    const resumed = await worker(await installedFeed("primary"), "primary", {
      installed: true,
      memory,
      fetchState: first.fetchState,
    });
    // The same reader for the same requests: there is nothing to measure again.
    expect(await resumed.tick(600)).toMatchObject({ outcome: "validated_unchanged" });
    expect(resumed.calls).toEqual(['status "status"']);
    expect(await qualification()).toMatchObject({ state: "qualified", sample: cold });
  },
  60_000,
);

it("leaves a trial its process was stopped in to the next start", async () => {
  const stop = new AbortController();
  const first = await worker(feed, "primary", { stalled: "tariffs", stopping: stop.signal });
  const poll = first.tick(0);
  await expect.poll(() => first.calls, { timeout: 15_000 }).toContain("tariffs");
  expect(await qualification()).toMatchObject({ state: "running", generation: 1 });
  stop.abort(new Error("scheduler shutdown"));
  expect((await poll)?.error).toContain("scheduler shutdown");
  first.job.retire("restart");
  // The publisher may still be answering the request that was cut, as far as anybody knows.
  await db.sql`UPDATE conditions.dispatch_reservation SET
    reserved_at=reserved_at-interval '1 hour', clear_at=clear_at-interval '1 hour'`;

  const next = await worker(feed, "primary");
  // Nothing of it was accepted: it goes on with the next tick, and not with its operator.
  expect(await next.tick(600)).toMatchObject({ outcome: "changed" });
  expect(next.calls).toEqual(["main", "status", "tariffs"]);
  expect(next.states).toEqual(["running", "running", "running"]);
  expect(await qualification()).toMatchObject({ state: "qualified", generation: 1 });
}, 60_000);

it("counts no trial that ended with its feed", async () => {
  const first = await worker(feed, "primary", { stalled: "tariffs" });
  const poll = first.tick(0);
  await expect.poll(() => first.calls, { timeout: 15_000 }).toContain("tariffs");
  expect(await qualification()).toMatchObject({ state: "running", failures: 1 });
  first.job.retire("paused");
  expect(await poll).toMatchObject({ superseded: true });
  const after = await qualification();
  expect(after).toMatchObject({ failures: 0 });
  expect(after?.retryAt).toBeUndefined();
}, 60_000);
