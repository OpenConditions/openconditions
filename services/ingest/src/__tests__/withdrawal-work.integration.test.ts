import { afterEach, expect, it, vi } from "vitest";
import { readApprovals } from "../acquisition/stored.js";
import { JobRefused, runJob } from "../authority/auxiliary.js";
import { workGate } from "../authority/dispatch.js";
import { guardEffects } from "../authority/permit.js";
import { createPreflightResponder } from "../instance/adoption.js";
import { InstanceOperations } from "../instance/operations.js";
import { readRoleView } from "../instance/view.js";
import { commandWork } from "../ops/command-work.js";
import { admitWork, testAuthority } from "./helpers/authority.js";
import {
  INSTANCE,
  IRVE,
  irveReader,
  MINETUR,
  osmRelease,
  readers,
  type TestInstance,
  testInstance,
  testRelease,
  WHO,
} from "./helpers/instance.js";

let t: TestInstance;
afterEach(async () => await t?.close());

const notice = async (digest: string) =>
  t.publisher.publish(undefined, {
    previous: await t.publisher.publish(t.ctx.image),
    withdraw: [{ digest, reason: "incorrect output", at: "2027-01-01T00:00:00Z" }],
  });
const reader = (family: string) =>
  t.ctx.image.manifest.artifacts.find((a) => a.family === family)!.digest;
const withoutFiles = () =>
  new InstanceOperations({
    ...t.ctx,
    image: {
      ...t.ctx.image,
      read: async () => {
        throw new Error("offline");
      },
    },
  });
async function start(role: "primary" | "heavy") {
  const authority = await testAuthority(t.sql, role);
  const [feed] = (await readRoleView(t.ctx, role)).plan.bulk;
  const admission = await admitWork(authority, {
    feed: feed!,
    purpose: "poll",
    at: new Date().toISOString(),
  });
  if (!("permit" in admission)) throw new Error(JSON.stringify(admission));
  const { permit } = admission;
  return {
    write: () => t.sql.begin((tx) => guardEffects(tx, permit)),
    page: () => workGate(authority, permit).gate({ host: "x", timeoutMs: 1000 }),
  };
}

it.each(["release", "reader", "file"] as const)(
  "applies a %s withdrawal without reopening the catalogue while old views are in use",
  async (part) => {
    t = await testInstance();
    await t.apply({ feeds: { [MINETUR]: {}, [IRVE]: { role: "heavy" } } });
    const fuel = await start("primary");
    const charge = await start("heavy");
    const digest =
      part === "release"
        ? t.ctx.image.digest
        : part === "reader"
          ? reader("charging/irve")
          : t.ctx.image.manifest.files.find((f) => f.path === "feeds/charging/fr.jsonc")!.digest;
    const word = await notice(digest);
    const result = await withoutFiles().import(word, WHO);
    expect(result.blocked.sort()).toEqual((part === "release" ? [MINETUR, IRVE] : [IRVE]).sort());
    await expect(charge.page()).rejects.toThrow(/superseded/);
    await expect(charge.write()).rejects.toThrow(/superseded/);
    if (part === "release") await expect(fuel.write()).rejects.toThrow(/superseded/);
    else await fuel.write();
    expect(
      await t.sql`SELECT source FROM conditions.source_poll_attempt WHERE outcome='superseded' ORDER BY source`,
    ).toEqual(result.blocked.map((source) => ({ source })));
    // A restored approval is reconciled even though the withdrawal itself is already known.
    await t.sql`UPDATE conditions.source_approval SET blocked=NULL WHERE source_id=${IRVE}`;
    expect((await t.operations.import(word, WHO)).blocked).toEqual([IRVE]);
    expect((await readApprovals(t.sql)).get(IRVE)?.blocked).toBe("withdrawn");
    expect((await t.operations.import(word, WHO)).decision).toBeUndefined();
  },
);

it("stops a command between pages, even if its feed was never approved", async () => {
  t = await testInstance();
  const word = await notice(reader("fuel/registers"));
  const transport = vi.fn(async () => new Response("ok"));
  const feed = (await readRoleView(t.ctx, "primary")).plan.catalog.feeds.find(
    (f) => f.id === MINETUR,
  )!;
  const work = commandWork(t.sql, INSTANCE, "test", transport as never);
  const page = "https://93.184.216.34/file";
  await expect(
    work(feed, async (job) => {
      await (await job.fetch(page)).text();
      await withoutFiles().import(word, WHO);
      await job.fetch(page);
    }),
  ).rejects.toThrow(JobRefused);
  expect(transport).toHaveBeenCalledTimes(1);
  await expect(work(feed, async () => "again")).rejects.toThrow(JobRefused);
});

it("ends an independent auxiliary job between decode and its write and refuses a restart", async () => {
  t = await testInstance({ image: osmRelease(1) });
  const word = await notice(reader("roads/osm"));
  const deps = { sql: t.sql, authority: await testAuthority(t.sql), fetch: vi.fn() };
  const job = { name: "@road-graph" } as const;
  await t.sql`CREATE TABLE effects (v int)`;
  const stored = await runJob(deps, job, async ({ commit }) => {
    await withoutFiles().import(word, WHO);
    return commit(async (tx) => {
      await tx`INSERT INTO effects VALUES (1)`;
      return "stored";
    });
  });
  expect(stored).toBeUndefined();
  expect(await t.sql`SELECT * FROM effects`).toHaveLength(0);
  expect(await runJob(deps, job, async () => "again")).toBeUndefined();
});

it("suspends unresolved consumers when the installation has lost its dependency index", async () => {
  t = await testInstance();
  await t.approve(IRVE, MINETUR);
  await t.sql`UPDATE conditions.importer_release SET dependencies=NULL`;
  const result = await withoutFiles().import(await notice(reader("charging/irve")), WHO);
  expect(result.blocked.sort()).toEqual([IRVE, MINETUR].sort());
});

async function answering<T>(
  run: (authority: Awaited<ReturnType<typeof testAuthority>>) => Promise<T>,
) {
  const authority = await testAuthority(t.sql);
  const respond = createPreflightResponder(t.ctx);
  const timer = setInterval(() => respond(authority.owner), 50);
  try {
    return await run(authority);
  } finally {
    clearInterval(timer);
  }
}

it.each(["poll", "cell"] as const)(
  "withdraws just the older compatible %s, including its late admission",
  async (purpose) => {
    t = await testInstance();
    await t.approve(MINETUR);
    const before = (await readRoleView(t.ctx, "primary")).plan.bulk[0]!;
    const other = testRelease(2, { readers: readers({ irve: irveReader("irve 2") }) });
    const second = await t.publisher.publish(other, {
      previous: await t.publisher.publish(t.ctx.image),
    });
    await t.operations.import(second, WHO);
    const taken = await t.publisher.publish(undefined, {
      previous: second,
      withdraw: [{ digest: t.ctx.image.digest, reason: "retired", at: "2027-01-01T00:00:00Z" }],
    });
    await answering(async (authority) => {
      const ask = (feed: typeof before) =>
        admitWork(authority, {
          feed,
          purpose,
          scope: purpose === "poll" ? "source" : "cell:one",
          at: new Date().toISOString(),
        });
      const old = await ask(before);
      if (!("permit" in old)) throw new Error(JSON.stringify(old));
      const { permit } = old;
      const write = () => t.sql.begin((tx) => guardEffects(tx, permit));
      const page = () => workGate(authority, permit).gate({ host: "x", timeoutMs: 1000 });
      expect(await t.apply({ release: { digest: other.digest } })).toMatchObject({
        outcome: "committed",
      });
      await write();
      expect((await t.operations.import(taken, WHO)).blocked).toEqual([]);
      await expect(write()).rejects.toThrow(/superseded/);
      await expect(page()).rejects.toThrow(/superseded/);
      expect(await ask(before)).toHaveProperty("refused");
      const after = (await readRoleView(t.ctx, "primary")).plan.bulk[0]!;
      const fresh = await ask(after);
      if (!("permit" in fresh)) throw new Error(JSON.stringify(fresh));
      await t.sql.begin((tx) => guardEffects(tx, fresh.permit));
    });
  },
);

it.each(["same", "replacement", "rollback"] as const)(
  "fences an auxiliary swap after a %s release",
  async (change) => {
    t = await testInstance({ image: osmRelease(1) });
    const readers = (await readRoleView(t.ctx, "primary")).importers;
    const next = osmRelease(2, change === "same" ? 1 : 2);
    await t.operations.import(await t.publisher.publish(next), WHO);
    await t.sql`CREATE TABLE effects (v int)`;
    await answering(async (authority) => {
      const deps = { sql: t.sql, authority, fetch: vi.fn(), importers: readers };
      const job = { name: "@road-graph" } as const;
      const result = await runJob(deps, job, async ({ commit, gate }) => {
        expect(await t.apply({ release: { digest: next.digest } })).toMatchObject({
          outcome: "committed",
        });
        if (change === "rollback")
          expect(
            await t.apply({ release: { digest: t.ctx.image.digest, downgrade: true } }),
          ).toMatchObject({ outcome: "committed" });
        if (change !== "same")
          await expect(gate({ host: "x", timeoutMs: 1000 })).rejects.toThrow(/superseded/);
        return commit(async (tx) => {
          await tx`INSERT INTO effects VALUES (1)`;
          return "stored";
        });
      });
      expect(result).toBe(change === "same" ? "stored" : undefined);
      expect(await t.sql`SELECT * FROM effects`).toHaveLength(change === "same" ? 1 : 0);
      if (change === "replacement") {
        expect(await runJob(deps, job, async () => "stale")).toBeUndefined();
        const adopted = (await readRoleView(t.ctx, "primary")).importers;
        expect(await runJob({ ...deps, importers: adopted }, job, async () => "fresh")).toBe(
          "fresh",
        );
      }
    });
  },
);
