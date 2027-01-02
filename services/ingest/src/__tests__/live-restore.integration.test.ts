import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { enterKey, FUEL, keyedFuel, keysUsed, pollsOf, STATIONS } from "./helpers/live-fuel.js";
import { type LiveService, liveService } from "./helpers/live-service.js";

/** The service as it ships loses its database and volumes, and comes back from its setup. */

const KEY = "a-key-to-restore-51a9";
const RECOVERY_KEY = "5e".repeat(32);
const WHY = ["--reason", "a live test"] as const;
const within = (timeout: number) => ({ timeout, interval: 100 });
/** Longer than the feed's cadence, so that a poll it should not make would show. */
const aWhile = () => new Promise((done) => setTimeout(done, 3_000));

let lost: LiveService;
let live: LiveService;
beforeEach(async () => {
  lost = await liveService();
}, 60_000);
afterEach(async () => {
  await live?.close();
  await lost?.close();
});

const epoch = async ({ db }: LiveService) =>
  (await db.sql`SELECT epoch::text AS epoch, started_at FROM conditions.federation_journal`)[0];
const recovery = async () =>
  JSON.parse((await live.instance("setup", "status", "--json")).out).recovery;
const stations = async ({ db }: LiveService) =>
  Number(
    (await db.sql`SELECT count(*) AS n FROM conditions.feature WHERE source_id = ${FUEL}`)[0]?.[
      "n"
    ],
  );

/** Where a process serves its metrics, and what it says there of what needs an operator. */
async function metrics() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return {
    env: { OPENCONDITIONS_METRICS_PORT: String(port) },
    said: async () =>
      (await (await fetch(`http://127.0.0.1:${port}/metrics`)).text())
        .split("\n")
        .filter((line) =>
          /^openconditions_(feed_waiting|importers_halted|recovery_held)/.test(line),
        )
        .sort(),
  };
}
const [WORKING, HELD] = [0, 1].map((held) => [
  "openconditions_importers_halted 0",
  `openconditions_recovery_held ${held}`,
]) as [string[], string[]];

it("is held on a database somebody restored from a backup, which knows nothing of a later denial", async () => {
  const scrape = await metrics();
  const first = lost.launch("primary", scrape.env);
  await first.ready();
  expect(await scrape.said()).toEqual(WORKING);
  await lost.offer(await keyedFuel(lost));
  expect((await lost.change("--release", "staged", "--approve", FUEL)).code).toBe(0);
  await expect
    .poll(scrape.said, within(25_000))
    .toEqual([`openconditions_feed_waiting{feed="${FUEL}",reason="credentials"} 1`, ...WORKING]);
  expect((await enterKey(lost, KEY)).code).toBe(0);
  await expect.poll(() => stations(lost), within(25_000)).toBeGreaterThan(0);
  first.child.kill("SIGKILL");
  await first.exited;
  // The backup, and what was decided after it.
  await lost.db.sql`
    INSERT INTO conditions.on_demand_quota (source_id, tokens, refilled_at, days)
    VALUES ('ocm-charging', 5, now(), '{"2025-01-01": 8}')`;
  live = await liveService({ succeeds: lost, restored: true });
  expect((await lost.instance("deny", FUEL, ...WHY)).code).toBe(0);
  const asked = lost.provider.asked.length;

  await live.lapse("primary");
  const held = live.launch("primary", scrape.env);
  await held.ready();
  expect(await scrape.said()).toEqual(HELD);
  expect(held.log()).toContain("the database went back in time");
  expect(await (await held.get("/status")).json()).toMatchObject({ recovery: "held" });
  const refused = await held.get("/feeds/status");
  expect(refused.status).toBe(503);
  await aWhile();
  expect(live.provider.asked).toHaveLength(asked);
  expect(await recovery()).toMatchObject({ state: "held", origin: "database" });

  expect((await live.instance("deny", FUEL, ...WHY)).code).toBe(0);
  const confirmed = ["--previous-stopped", "--restrictions-current", ...WHY];
  expect(await live.instance("setup", "resume", ...confirmed)).toMatchObject({ code: 0 });
  const [quota] = await live.db.sql`
    SELECT tokens, days -> '2025-01-01' AS prior,
           days -> to_char(refilled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS spent
      FROM conditions.on_demand_quota WHERE source_id = 'ocm-charging'`;
  expect(quota).toMatchObject({ tokens: 0, prior: 8, spent: 2000 });
  const served = async () => {
    const answer = await held.get("/feeds/status");
    await answer.arrayBuffer();
    return answer.status;
  };
  await expect.poll(served, within(15_000)).toBe(200);
  await aWhile();
  expect(live.provider.asked).toHaveLength(asked);
  // The feed was denied, and nobody has to be told of it.
  expect(await scrape.said()).toEqual(WORKING);
}, 120_000);

it("stays held though the first start on the database that went back fails", async () => {
  live = lost;
  const first = lost.launch("primary");
  await first.ready();
  const mark = join(lost.directory, "primary", "database-mark-primary.json");
  await expect.poll(() => existsSync(mark), within(15_000)).toBe(true);
  first.child.kill("SIGTERM");
  await first.exited;
  // As if the database had gone back by one start: the next one catches up with the mark.
  const seen = JSON.parse(await readFile(mark, "utf8"));
  await writeFile(mark, JSON.stringify({ ...seen, incarnation: seen.incarnation + 1 }));

  const failing = lost.launch("primary", { OPENCONDITIONS_SECRETS_KEY: "ab".repeat(32) });
  expect(await failing.exited).not.toBe(0);
  await lost.lapse("primary");
  const next = lost.launch("primary");
  await next.ready();
  expect(await (await next.get("/status")).json()).toMatchObject({ recovery: "held" });
}, 120_000);

it("comes back held, learns of a denial the export is older than, and reads its feeds anew", async () => {
  live = await liveService({ succeeds: lost });
  const bundle = await keyedFuel(lost);
  const first = lost.launch("primary");
  await first.ready();
  await lost.offer(bundle);
  expect((await lost.change("--release", "staged", "--approve", FUEL)).code).toBe(0);
  expect((await enterKey(lost, KEY)).code).toBe(0);
  await expect.poll(() => stations(lost), within(25_000)).toBeGreaterThan(0);
  const before = await stations(lost);

  const recoveryKey = join(lost.directory, "recovery-key");
  await writeFile(recoveryKey, RECOVERY_KEY);
  const file = join(lost.directory, "setup");
  const withKey = ["--recovery-key", recoveryKey];
  const written = await lost.instance("setup", "export", "--out", file, ...withKey, ...WHY);
  expect(written).toMatchObject({ code: 0, err: "" });
  // After the export, and before the loss.
  expect((await lost.instance("deny", FUEL, ...WHY)).code).toBe(0);
  first.child.kill("SIGKILL");
  await first.exited;
  const asked = lost.provider.asked.length;

  const verified = await live.instance("setup", "verify", file, ...withKey);
  expect(verified).toMatchObject({ code: 0, err: "" });
  const restored = await live.instance(
    ...["setup", "restore", file, ...withKey, "--bundle", await live.save(bundle), ...WHY],
  );
  expect(restored).toMatchObject({ code: 0 });
  expect(restored.out).toContain("Installed release 2.");
  expect(restored.out + restored.err + verified.out).not.toContain(KEY);
  // A second owner finds it taken.
  const again = await live.instance("setup", "restore", file, ...withKey, ...WHY);
  expect(again.code).not.toBe(0);
  expect(again.err).toContain("the database is not empty");

  const held = live.launch("primary");
  await held.ready();
  const health = await held.get("/status");
  expect([health.status, await health.json()]).toMatchObject([200, { recovery: "held" }]);
  const refused = await held.get("/feeds/status");
  expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "60"]);
  await aWhile();
  expect(live.provider.asked).toHaveLength(asked);
  expect((await live.instance("setup", "resume", ...WHY)).err).toContain(
    "the earlier one is stopped",
  );

  // The denial is repeated first, so nothing of the feed is asked for when the instance goes on.
  expect((await live.instance("deny", FUEL, ...WHY)).code).toBe(0);
  const confirmed = ["--previous-stopped", "--restrictions-current", ...WHY];
  // It says at once what each feed waits for.
  expect(await live.instance("setup", "resume", ...confirmed)).toMatchObject({
    code: 0,
    out: expect.stringMatching(new RegExp(`fuel/fuel: waiting\\n\\s+${FUEL}: `)),
  });
  // Read to its end: an answer left unread would keep the service from stopping below.
  const served = async () => {
    const answer = await held.get("/feeds/status");
    await answer.arrayBuffer();
    return answer.status;
  };
  await expect.poll(served, within(15_000)).toBe(200);
  await aWhile();
  expect(live.provider.asked).toHaveLength(asked);
  expect(await pollsOf(live)).toEqual([]);

  // Allowed again, it waits for what the lost one may have on its way, and then goes by the same key.
  expect((await live.change("--retained", FUEL)).code).toBe(0);
  await aWhile();
  expect(live.provider.asked).toHaveLength(asked);
  expect(await recovery()).toMatchObject({
    state: "rebuilding",
    products: [
      {
        product: "fuel/fuel",
        state: "waiting",
        waiting: [{ id: FUEL, why: expect.stringContaining("asked again from ") }],
      },
    ],
  });
  await live.db.sql`UPDATE conditions.dispatch_reservation
                       SET reserved_at = now() - interval '1 hour', clear_at = now()`;
  await expect.poll(() => stations(live), within(25_000)).toBe(before);
  expect(keysUsed(live).at(-1)).toBe(KEY);
  // Nothing of what was held before the loss is relied on.
  expect(live.provider.to(STATIONS)[asked]?.conditional).toBe(false);
  await expect.poll(async () => (await recovery()).state, within(10_000)).toBe("complete");
  expect((await epoch(live))?.["epoch"]).not.toBe((await epoch(lost))?.["epoch"]);

  // An ordinary restart rotates nothing, and is no recovery.
  const standing = await epoch(live);
  const keys = () => live.db.sql`SELECT * FROM conditions.provider_credential_value`;
  const sealed = await keys();
  held.child.kill("SIGTERM");
  await held.exited;
  const polls = (await pollsOf(live)).length;
  const restarted = live.launch("primary");
  await restarted.ready();
  await expect
    .poll(async () => (await pollsOf(live)).length, within(25_000))
    .toBeGreaterThan(polls);
  expect(await epoch(live)).toEqual(standing);
  expect(await keys()).toEqual(sealed);
  expect(existsSync(join(live.directory, "raw"))).toBe(true);
  for (const text of [held.log(), restarted.log()]) expect(text).not.toContain(KEY);
}, 300_000);
