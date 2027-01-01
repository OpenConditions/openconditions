import { readFileSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SecretsKey, sealInstanceId } from "@openconditions/core/server";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it } from "vitest";
import { InstanceOperations } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import type { Bundle } from "../releases/bundle.js";
import type { Release } from "../releases/release.js";
import { ExecutionCache } from "../releases/store.js";
import { ownDefinition, tryingRunner, WHO } from "./helpers/instance.js";
import { derived, type LiveService, liveService } from "./helpers/live-service.js";

const IRVE = "fr-irve-charging";
const FUEL = "es-minetur-fuel";
const fixture = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../../packages/${path}`, import.meta.url)));
/** Where each endpoint lies, by a part of its address. */
const BASE = "4ca78c71";
const STATUS = "irve-dynamique";
const TARIFFS = "95b787a1";
const STATIONS = "minetur.gob.es";

let live: LiveService;
/** The image's release with the feeds polled in seconds, which the tests wait for. */
let quick: Release;
let published: Bundle;
beforeEach(async () => {
  live = await liveService();
  const { provider, publisher } = live;
  provider.serve(BASE, fixture("charging/src/__tests__/fixtures/irve-static.csv"));
  // As captured, but of a minute ago: a state of months ago is none.
  const states = fixture("charging/src/__tests__/fixtures/irve-dynamic.csv").toString("utf8");
  const recent = new Date(Date.now() - 60_000).toISOString();
  provider.serve(STATUS, Buffer.from(states.replace(/2026-10-0[^,]+/g, recent)));
  provider.serve(TARIFFS, fixture("charging/src/__tests__/fixtures/irve-tariffs.csv"));
  provider.serve(STATIONS, fixture("fuel/src/__tests__/fixtures/minetur-stations.json"));
  quick = await derived(live.image, 2, {
    files: {
      "feeds/charging/fr.jsonc": (text) => text.replace('"cadenceSec": 600', '"cadenceSec": 2'),
      "feeds/roads/nl.jsonc": (text) => text.replace('"cadenceSec": 60', '"cadenceSec": 2'),
      "feeds/fuel/es.jsonc": (text) => text.replace('"cadenceSec": 1800', '"cadenceSec": 2'),
    },
  });
  published = await publisher.publish(quick);
});
afterEach(async () => {
  await live?.close();
});

/** The polls of a source that were admitted: a tick while one runs is none. */
const attempts = async (source: string) => [
  ...(await live.db.sql<{ id: number; outcome: string; role: string; generation: number }[]>`
    SELECT id::int, outcome, role, generation FROM conditions.source_poll_attempt
     WHERE source = ${source} AND outcome <> 'skipped_overlap' ORDER BY id`),
];
const finished = async (source: string) =>
  (await attempts(source)).filter(({ outcome }) => outcome !== "running").length;
const states = async () =>
  (
    await live.db.sql<{ value: string }[]>`
      SELECT DISTINCT value_text AS value FROM conditions.observation_latest
       WHERE source_id = ${IRVE} AND property = 'charging.evse_status' ORDER BY 1`
  ).map(({ value }) => value);
const status = async () => JSON.parse((await live.instance("status", "--json")).out);
const within = (timeout: number) => ({ timeout, interval: 200 });

/** Starts the primary and moves it to the quick release with the named feeds approved. */
async function started(...feeds: string[]) {
  const primary = live.launch("primary");
  await primary.ready();
  expect(live.provider.asked).toEqual([]);
  await live.offer(published);
  const { code } = await live.change(
    "--release",
    "staged",
    ...feeds.flatMap((id) => ["--approve", id]),
  );
  expect(code).toBe(0);
  return primary;
}

it("runs the installed release on cold primary, worker and raw CLI without image readers, then without the manifest", async () => {
  const ndw = "nl-ndw-events";
  live.provider.serve(
    "actueel_beeld.xml.gz",
    fixture("roads/src/__tests__/fixtures/ndw/actueel_beeld.xml"),
  );
  const first = await started();
  const stop = async (host: ReturnType<typeof live.launch>) => {
    host.child.kill("SIGTERM");
    await host.exited;
  };
  await stop(first);
  const change = await live.change("--approve", ndw, "--approve", FUEL, "--role", `${FUEL}=heavy`);
  expect(change.code).toBe(0);
  const root = resolve(import.meta.dirname, "../..");
  const dist = await mkdtemp(join(root, "node_modules/.oc-no-defaults-"));
  try {
    await cp(join(root, "dist"), dist, {
      recursive: true,
      filter: (path) => basename(path) !== "importers" && !path.endsWith(".map"),
    });
    await writeFile(join(dist, "package.json"), '{"type":"module"}');
    for (const stage of ["manifest", "bare"]) {
      if (stage === "bare") await rm(join(dist, "release.json"));
      // Each cold start must actually adopt and poll. A listening socket
      // or a successful attempt from the previous process proves neither.
      const prior = await attempts(FUEL);
      const roads = await attempts(ndw);
      const worker = live.launch(
        "heavy",
        { OPENCONDITIONS_STATE_DIR: join(live.directory, stage, "heavy") },
        dist,
      );
      await worker.ready();
      const primary = live.launch(
        "primary",
        { OPENCONDITIONS_STATE_DIR: join(live.directory, stage, "primary") },
        dist,
      );
      await primary.ready();
      const successful = async (id: string, before: number, role: string) =>
        (await attempts(id))
          .slice(before)
          .some(
            (poll) =>
              poll.role === role &&
              (poll.outcome === "changed" ||
                (before > 0 && poll.outcome === "validated_unchanged")),
          );
      await expect.poll(() => successful(FUEL, prior.length, "heavy"), within(20_000)).toBe(true);
      await expect.poll(() => successful(ndw, roads.length, "primary"), within(20_000)).toBe(true);
      // Adoption is published by the lease heartbeat, after listening starts.
      await expect.poll(status, within(15_000)).toMatchObject({
        release: { digest: quick.digest },
        roles: [
          { live: true, current: true, problems: {} },
          { live: true, current: true, problems: {} },
        ],
      });
      await stop(primary);
      await stop(worker);
      const replay = await live.raw(dist, "replay", ndw, "--from", "2000-01-01T00:00:00Z");
      expect(replay.code, replay.err).toBe(0);
      expect(replay.out).toMatch(/[1-9]\d* same, 0 changed, 0 new, 0 gone/);
    }
    const reader = quick.manifest.artifacts.find((a) => a.family === "roads/datex2")!;
    const damage = () => live.db.sql`UPDATE conditions.release_content
      SET data = ${Buffer.from("broken")} WHERE digest = ${reader.digest}`;
    // Ordinary writes cannot store corrupt bytes. Simulate storage damage
    // in this disposable database to exercise the reader's independent check.
    await expect(damage()).rejects.toMatchObject({
      constraint_name: "release_content_digest_check",
    });
    await live.db
      .sql`ALTER TABLE conditions.release_content DROP CONSTRAINT release_content_digest_check`;
    expect((await damage()).count).toBe(1);
    const refused = await live.raw(dist, "replay", ndw, "--from", "2000-01-01T00:00:00Z");
    expect(refused.out, refused.err).toContain("unavailable (reader refused");
    expect(refused.out).not.toContain("same,");
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
}, 150_000);

it("replaces one importer while it runs: an unrelated poll finishes, and no base is fetched again", async () => {
  const { provider, publisher } = live;
  const primary = await started(IRVE, FUEL);
  const pid = primary.child.pid;
  await expect.poll(states, within(20_000)).toContain("occupied");
  await expect.poll(() => finished(FUEL), within(10_000)).toBeGreaterThan(0);

  // An edit of the interval moves the timer: no validator, base or approval is lost by it.
  await live.change("--cadence", `${IRVE}.status=4`);
  await expect.poll(async () => (await status()).roles[0].current, within(12_000)).toBe(true);
  const since = provider.to(STATUS).length;
  await expect.poll(() => provider.to(STATUS).length, within(15_000)).toBeGreaterThan(since + 2);
  const gaps = provider.to(STATUS).slice(since);
  for (const [i, { at, status: answer }] of gaps.entries()) {
    expect(answer).toBe(304);
    const before = gaps[i - 1];
    if (before) expect(at - before.at).toBeGreaterThan(3_000);
  }
  expect(provider.to(BASE)).toHaveLength(1);

  // A fuel poll is on its way, and stays so over the whole update.
  const letGo = provider.hold(STATIONS);
  // The held one, not one that had its answer already and is just ending.
  await expect.poll(() => provider.waiting(STATIONS), within(8_000)).toBe(1);
  const unrelated = (await attempts(FUEL)).at(-1)!;
  expect(unrelated.outcome).toBe("running");
  const mapped = await derived(quick, 3, {
    readers: {
      "charging/irve": (code) => code.replace('occupe:"occupied"', 'occupe:"reserved"'),
    },
  });
  published = await publisher.publish(mapped, { previous: published });
  await live.offer(published);
  const { code, decision } = await live.change("--release", "staged");
  expect([code, decision["outcome"]]).toEqual([0, "committed"]);

  // The publisher answers that nothing changed, and the new reader still reads all of it.
  await expect.poll(states, within(25_000)).toContain("reserved");
  expect(await states()).not.toContain("occupied");
  expect(
    provider
      .to(STATUS)
      .slice(1)
      .every(({ status: answer }) => answer === 304),
  ).toBe(true);
  expect([provider.to(BASE).length, provider.to(TARIFFS).length]).toEqual([1, 1]);

  const during = (await attempts(FUEL)).at(-1)!;
  expect(during).toEqual(unrelated);
  letGo();
  await expect
    .poll(
      async () => (await attempts(FUEL)).find(({ id }) => id === unrelated.id)?.outcome,
      within(10_000),
    )
    .toMatch(/changed|validated_unchanged/);
  expect((await attempts(FUEL)).every(({ generation }) => generation === 1)).toBe(true);
  expect(primary.child.pid).toBe(pid);
  expect(primary.child.exitCode).toBeNull();
  expect((await status()).release.sequence).toBe(3);
  expect((await status()).roles).toMatchObject([
    { role: "primary", live: true, current: true, problems: {} },
  ]);
}, 120_000);

it("a worker starts before the next primary and follows an assignment without a restart", async () => {
  const initial = live.launch("primary");
  await initial.ready();
  initial.child.kill("SIGTERM");
  await initial.exited;
  const worker = live.launch("heavy");
  await worker.ready();
  expect(worker.log()).toContain("no feed is approved for this process");
  await started(FUEL);
  await expect.poll(() => finished(FUEL), within(20_000)).toBeGreaterThan(0);
  await live.change("--role", `${FUEL}=heavy`);
  const pollers = async () => [...new Set((await attempts(FUEL)).map(({ role }) => role))];
  await expect.poll(pollers, within(25_000)).toEqual(["primary", "heavy"]);
  // From the moment the other process polls it, the first one does not.
  const all = await attempts(FUEL);
  const moved = all.findIndex(({ role }) => role === "heavy");
  expect(all.slice(moved).every(({ role }) => role === "heavy")).toBe(true);
  await expect
    .poll(async () => (await status()).roles, within(12_000))
    .toMatchObject([
      { role: "primary", live: true, current: true },
      { role: "heavy", live: true, current: true },
    ]);
  expect(worker.child.exitCode).toBeNull();
}, 90_000);

it("is in force after a crash between the commit and its adoption", async () => {
  const primary = await started(IRVE, FUEL);
  await expect.poll(() => finished(FUEL), within(20_000)).toBeGreaterThan(0);
  await expect.poll(() => finished(IRVE), within(20_000)).toBeGreaterThan(0);
  const paused = live.instance("pause", FUEL, "--reason", "a live test");
  await expect
    .poll(
      async () =>
        (
          await live.db
            .sql`SELECT blocked FROM conditions.source_approval WHERE source_id = ${FUEL}`
        )[0]?.["blocked"],
      { timeout: 10_000, interval: 10 },
    )
    .toBe("paused");
  primary.child.kill("SIGKILL");
  await primary.exited;
  expect((await paused).code).toBe(0);
  const before = await status();
  expect(before.roles[0].adoptedRevision).toBeLessThan(before.revision);
  const polled = (await attempts(FUEL)).length;
  await live.lapse("primary");
  const next = live.launch("primary");
  await next.ready();
  await expect.poll(async () => (await status()).roles[0].current, within(12_000)).toBe(true);
  const irve = await finished(IRVE);
  expect(next.log()).not.toContain("the database went back in time");
  await expect.poll(() => finished(IRVE), within(15_000)).toBeGreaterThan(irve);
  expect(await attempts(FUEL)).toHaveLength(polled);
  // Nothing of the process that died is left open.
  expect((await attempts(FUEL)).some(({ outcome }) => outcome === "running")).toBe(false);
}, 90_000);

it("starts under an image an own definition goes beyond, on the release it has, and says what to do", async () => {
  const { db, directory, image } = live;
  const fuel = "feeds/fuel/es.jsonc";
  // What ran before this image: of the same number, and it asked for the prices twice as often.
  const earlier = await derived(image, image.manifest.sequence, {
    files: { [fuel]: (text) => text.replace('"cadenceSec": 1800', '"cadenceSec": 900') },
  });
  const ctx = {
    sql: db.sql,
    instanceId: "live.example.org",
    secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
    // Only the catalogue differs. Preflight can run the exact same image readers.
    image: { ...earlier, locate: image.locate },
    cache: new ExecutionCache(join(directory, "earlier")),
    importers: tryingRunner(),
    env: { NODE_ENV: "test" },
  };
  await sealInstanceId(db.sql, ctx.instanceId);
  await settleInstance(ctx);
  // From here on that release is at hand as the database has it.
  const operations = new InstanceOperations({ ...ctx, image });
  const main = { url: `https://sedeaplicaciones.${STATIONS}/mine`, cadenceSec: 900 };
  const local = { [FUEL]: ownDefinition(fuel, { endpoints: { main } }) };
  const change = { local, feeds: { [FUEL]: {} } };
  const expected = await operations.preview(change);
  const applied = await operations.apply({ ...WHO, change, expected });
  expect(applied.outcome).toBe("committed");

  const primary = live.launch("primary");
  await primary.ready();
  expect((await primary.get("/status")).status).toBe(200);
  await expect.poll(async () => (await status()).roles[0].current, within(12_000)).toBe(true);
  const { release, decisions, roles, feeds } = await status();
  expect(release.digest).toBe(earlier.digest);
  expect(roles).toMatchObject([{ live: true, problems: {} }]);
  expect(feeds).toMatchObject([{ id: FUEL, approved: true }]);
  const refused = decisions.find(({ outcome }: { outcome: string }) => outcome === "refused");
  expect(refused.result.blockers).toMatchObject([
    { code: "catalogue", feed: FUEL, remedy: expect.stringContaining(`--undefine ${FUEL}`) },
  ]);
  expect((await live.instance("status")).out).toContain(`--undefine ${FUEL}`);
  expect(primary.child.exitCode).toBeNull();
}, 60_000);
