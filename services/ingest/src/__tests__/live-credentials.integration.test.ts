import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Bundle } from "../releases/bundle.js";
import { derived, type LiveService, liveService } from "./helpers/live-service.js";

/** The service as it ships, reading a provider that asks for a key and arrives with a new release. */

const FUEL = "es-minetur-fuel";
const STATIONS = "minetur.gob.es";
const KEYS = ["first-key-51a9", "second-key-8c32", "third-key-77d1"] as const;
const within = (timeout: number) => ({ timeout, interval: 100 });

let live: LiveService;
let keyed: Bundle;
beforeEach(async () => {
  live = await liveService();
  const stations = new URL(
    "../../../../packages/fuel/src/__tests__/fixtures/minetur-stations.json",
    import.meta.url,
  );
  live.provider.serve(STATIONS, readFileSync(fileURLToPath(stations)));
  const release = await derived(live.image, 2, {
    files: {
      "feeds/fuel/es.jsonc": (text) =>
        text.replace('"cadenceSec": 1800', '"cadenceSec": 2').replace(
          '"format": "minetur",',
          `"format": "minetur",
             "auth": { "kind": "header-key", "header": "X-Api-Key", "credential": "api_key" },
             "credentials": { "api_key": { "title": "A key the image has never heard of" } },`,
        ),
    },
  });
  keyed = await live.publisher.publish(release);
}, 60_000);
afterEach(async () => {
  await live?.close();
});

const attempts = async () => [
  ...(await live.db.sql<{ id: number; outcome: string; role: string; error: string | null }[]>`
    SELECT id::int, outcome, role, error FROM conditions.source_poll_attempt
     WHERE source = ${FUEL} AND outcome <> 'skipped_overlap' ORDER BY id`),
];
const used = () => live.provider.to(STATIONS).map(({ key }) => key);
async function enter(key: string, ...more: string[]) {
  const path = join(live.directory, "key");
  await writeFile(path, key);
  const why = ["--reason", "a live test"];
  const done = await live.instance(
    ...["credentials", "set", FUEL, "--value", `api_key=${path}`, ...more, ...why],
  );
  expect(done.err).not.toContain(key);
  return done;
}

it("takes credentials up, replaces them between polls and revokes them in the middle of one", async () => {
  const { provider } = live;
  const primary = live.launch("primary");
  await primary.ready();
  await live.offer(keyed);
  const started = await live.change("--release", "staged", "--approve", FUEL);
  expect(started.code).toBe(0);
  await expect.poll(() => primary.log(), within(15_000)).toContain("missing credentials");
  // Without a key nobody is asked, and the feed's status says why.
  expect(provider.asked).toEqual([]);

  expect((await enter(KEYS[0])).code).toBe(0);
  await expect.poll(() => used().length, within(20_000)).toBeGreaterThan(0);

  // One poll is on its way while the key is replaced: it ends with the one it began with.
  const letGo = provider.hold(STATIONS);
  await expect.poll(async () => (await attempts()).at(-1)?.outcome, within(8_000)).toBe("running");
  const during = (await attempts()).at(-1)!;
  await expect.poll(() => provider.waiting(STATIONS), within(5_000)).toBe(1);
  expect((await enter(KEYS[1], "--access", "same")).code).toBe(0);
  letGo();
  const ended = async (id: number) => (await attempts()).find((a) => a.id === id)?.outcome;
  await expect.poll(() => ended(during.id), within(10_000)).toMatch(/changed|validated_unchanged/);
  await expect.poll(() => used().at(-1), within(15_000)).toBe(KEYS[1]);
  const switched = used().indexOf(KEYS[1]);
  expect(
    used()
      .slice(0, switched)
      .every((key) => key === KEYS[0]),
  ).toBe(true);

  // Another one is on its way when the key is revoked: it stores nothing, and nobody is asked again.
  const release = provider.hold(STATIONS);
  await expect.poll(() => provider.waiting(STATIONS), within(10_000)).toBe(1);
  const last = (await attempts()).at(-1)!;
  const revoked = await live.instance("credentials", "revoke", FUEL, "--reason", "leaked");
  expect(revoked.code).toBe(0);
  const asked = used().length;
  release();
  await expect.poll(() => ended(last.id), within(10_000)).toBe("superseded");
  await new Promise((done) => setTimeout(done, 5_000));
  expect(used().length).toBeLessThanOrEqual(asked + 1);

  const log = primary.log();
  const [status] = await live.db.sql`
    SELECT last_error FROM conditions.source_status WHERE source = ${FUEL}`;
  const said = [log, JSON.stringify(status), (await live.instance("status", "--json")).out];
  for (const key of KEYS) expect(said.join("\n")).not.toContain(key);
  expect(primary.child.exitCode).toBeNull();
}, 120_000);

it("revokes what the heavy process sends while there is no primary", async () => {
  const primary = live.launch("primary");
  await primary.ready();
  await live.offer(keyed);
  await live.change("--release", "staged", "--approve", FUEL, "--role", `${FUEL}=heavy`);
  await enter(KEYS[0]);
  const heavy = live.launch("heavy");
  await heavy.ready();
  await expect.poll(() => used().length, within(25_000)).toBeGreaterThan(0);
  expect((await attempts()).every(({ role }) => role === "heavy")).toBe(true);
  primary.child.kill("SIGKILL");
  await primary.exited;

  const release = live.provider.hold(STATIONS);
  await expect.poll(() => live.provider.waiting(STATIONS), within(10_000)).toBe(1);
  const revoked = await live.instance("credentials", "revoke", FUEL, "--reason", "leaked");
  expect(revoked.code).toBe(0);
  const under = (await attempts()).at(-1)!;
  release();
  await expect
    .poll(async () => (await attempts()).find(({ id }) => id === under.id)?.outcome, within(10_000))
    .toBe("superseded");
  const asked = used().length;
  await expect.poll(() => heavy.log(), within(15_000)).toMatch(/were revoked at/);
  await new Promise((done) => setTimeout(done, 4_000));
  expect(used()).toHaveLength(asked);
  expect(heavy.child.exitCode).toBeNull();
}, 120_000);
