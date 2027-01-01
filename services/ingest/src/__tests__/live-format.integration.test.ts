import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { artifactPath, slotAgreement } from "@openconditions/importer-contract";
import { expect, it } from "vitest";
import { entryOf, writeArtifact } from "../../tools/build-importers.js";
import { ordinaryDeclarations } from "../importers/ordinary.js";
import { SLOTS } from "../importers/registry.js";
import { type Release, sha256 } from "../releases/release.js";
import { IRVE } from "./helpers/instance.js";
import { derived, type LiveService, liveService } from "./helpers/live-service.js";
import { feed, key, slot } from "./helpers/river.js";

const bridge = "lu-bridge-events";
const staged = ["--release", "staged"];
const within = { timeout: 25000, interval: 250 };
const fixture = (role: string) =>
  readFile(
    new URL(
      `../../../../packages/charging/src/__tests__/fixtures/irve-${role}.csv`,
      import.meta.url,
    ),
    "utf8",
  );

/** Build one new family separately, after the compiled host has started. */
async function addRiver(live: LiveService, base: Release) {
  const { path, ...reader } = await writeArtifact({
    family: key,
    entry: entryOf(join(import.meta.dirname, "importers/river.ts")),
    directory: live.directory,
    name: () => "roads-river.mjs",
    slots: [{ slot: key, modes: ["full"], plan: false, decoders: [] }],
  });
  const changed = await derived(base, base.manifest.sequence + 1, {
    files: {
      "feeds/roads/lu.jsonc": (text) =>
        text.replace('"feeds": [', `"feeds": [${JSON.stringify(feed)},`),
    },
  });
  const manifest = {
    ...changed.manifest,
    feedIds: [...changed.manifest.feedIds, bridge].sort(),
    ordinary: [
      ...changed.manifest.ordinary,
      ...ordinaryDeclarations([reader], new Map([[key, slot]])),
    ],
    slots: { ...changed.manifest.slots, [key]: slotAgreement(slot) },
    artifacts: [...changed.manifest.artifacts, reader],
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  return {
    ...changed,
    bytes,
    manifest,
    digest: sha256(bytes),
    read: (name: string) => (name === artifactPath(reader) ? readFile(path) : changed.read(name)),
  };
}

it("runs a separately delivered format and backports a parser on one unchanged service, then rolls both back", async ({
  onTestFinished,
}) => {
  const live = await liveService();
  onTestFinished(() => live.close());
  const {
    publisher,
    provider,
    image,
    db: { sql },
  } = live;
  const primary = live.launch("primary");
  await primary.ready();
  const worker = live.launch("heavy");
  await worker.ready();
  const pid = primary.child.pid;
  const heavy = worker.child.pid;
  expect(SLOTS.has(key)).toBe(false);
  expect(image.manifest.slots[key]).toBeUndefined();
  provider.serve("bridge.example", Buffer.from("007|A 7|6.1|49.7"));
  provider.serve(
    "4ca78c71",
    Buffer.from((await fixture("static")).replace("adresse_station", "adresse_du_site")),
  );
  provider.serve(
    "irve-dynamique",
    Buffer.from(
      (await fixture("dynamic")).replace(
        /2026-10-0[^,]+/g,
        new Date(Date.now() - 60000).toISOString(),
      ),
    ),
  );
  provider.serve("95b787a1", Buffer.from(await fixture("tariffs")));
  const quick = await derived(image, image.manifest.sequence + 1, {
    files: {
      "feeds/charging/fr.jsonc": (text) => text.replace('"cadenceSec": 600', '"cadenceSec": 2'),
    },
  });
  const first = await publisher.publish(quick);
  await live.offer(first);
  expect(
    await live.change(...staged, "--approve", IRVE, "--limit", "database=100GB"),
  ).toMatchObject({ code: 0 });
  const sites = async () => [
    ...(await sql`SELECT id,record #>> '{location,address,city}' AS city FROM conditions.feature WHERE source_id=${IRVE} AND tombstoned_at IS NULL ORDER BY id`),
  ];
  await expect.poll(sites, within).toHaveLength(5);
  const original = await sites();
  expect(original.every((s) => s["city"] === null)).toBe(true);
  const states = async () => [
    ...(await sql`SELECT series_id, value_text FROM conditions.observation_latest WHERE source_id=${IRVE} AND property='charging.evse_status' ORDER BY series_id`),
  ];
  const initialStates = await states();
  expect(initialStates.length).toBeGreaterThan(0);
  const next = await addRiver(live, quick);
  const second = await publisher.publish(next, { previous: first });
  await live.offer(second);
  const args = [...staged, "--approve", bridge, "--role", `${bridge}=heavy`];
  const preview = JSON.parse((await live.instance("preview", "--json", ...args)).out);
  const digest = next.manifest.artifacts.at(-1)!.digest;
  expect(preview.release).toMatchObject({ kind: "both", code: [{ family: key, digest }] });
  const refused = await live.instance(
    "apply",
    "--json",
    ...args,
    "--preview",
    preview.token,
    "--reason",
    "no code approval",
  );
  expect(JSON.parse(refused.out)).toMatchObject({
    outcome: "refused",
    result: { blockers: [{ code: "code_approval" }] },
  });
  expect(provider.to("bridge.example")).toEqual([]);
  expect(await live.change(...args)).toMatchObject({ code: 0 });
  const crossings = async () => [
    ...(await sql`SELECT id,record #>> '{provenance,sourceFormat}' AS format,record #>> '{provenance,attribution,provider}' AS provider FROM conditions.situation WHERE source_id=${bridge} AND tombstoned_at IS NULL`),
  ];
  await expect
    .poll(crossings, within)
    .toEqual([{ id: `oc:situation:${bridge}:007`, format: "river", provider: "Bridge authority" }]);

  const status = async () => JSON.parse((await live.instance("status", "--json")).out);
  expect((await status()).release.packages[key]).toBe(sha256(Buffer.from(digest)));

  const fixed = await derived(next, next.manifest.sequence + 1, {
    readers: { "charging/irve": (code) => code.replaceAll("adresse_station", "adresse_du_site") },
  });
  const third = await publisher.publish(fixed, { previous: second });
  await live.offer(third);
  const patch = JSON.parse((await live.instance("preview", "--json", ...staged)).out);
  expect(patch.release).toMatchObject({ kind: "code", code: [{ family: "charging/irve" }] });
  expect(await live.change(...staged)).toMatchObject({ code: 0 });
  await expect
    .poll(async () => (await sites()).map((s) => s["city"]), within)
    .toContain("Bailly-romainvilliers");
  expect((await sites()).map((s) => s["id"])).toEqual(original.map((s) => s["id"]));
  expect(await states()).toEqual(initialStates);
  expect(provider.to("4ca78c71")).toHaveLength(1);
  expect([
    ...(await sql`SELECT DISTINCT role FROM conditions.source_poll_attempt WHERE source=${bridge}`),
  ]).toEqual([{ role: "heavy" }]);
  expect(await live.change("--release", "previous", "--downgrade")).toMatchObject({ code: 0 });
  await expect.poll(sites, within).toEqual(original);
  expect(
    await live.change("--release", "image", "--downgrade", "--deselect", bridge),
  ).toMatchObject({ code: 0 });
  await expect
    .poll(async () => JSON.parse((await live.instance("status", "--json")).out), within)
    .toMatchObject({
      release: { digest: image.digest },
      roles: [
        { role: "primary", current: true, problems: {} },
        { role: "heavy", current: true, problems: {} },
      ],
    });
  // A valid publisher signature still cannot qualify a different patch or grant a host power.
  let previous = third;
  for (const [index, unsupported] of [/not tested with/, /need other-capability/].entries()) {
    const manifest = { ...fixed.manifest, sequence: fixed.manifest.sequence + index + 1 };
    const bytes = Buffer.from(
      JSON.stringify({
        ...manifest,
        ...(index === 0
          ? { testedHosts: [{ ...manifest.testedHosts[0], core: "99.0.0" }] }
          : { capabilities: [...manifest.capabilities, "other-capability"] }),
      }),
    );
    previous = await publisher.publish(
      { ...fixed, bytes, digest: sha256(bytes), manifest },
      { previous },
    );
    const rejected = await live.instance("import", await live.save(previous), "--json");
    expect(rejected.code).toBe(1);
    expect(JSON.parse(rejected.out).unsupported).toMatch(unsupported);
    const still = await status();
    expect(still.staged).toBeUndefined();
    expect(still.release.digest).toBe(image.digest);
  }
  expect(worker.child.pid).toBe(heavy);
  expect(worker.child.exitCode).toBeNull();
  expect(primary.child.pid).toBe(pid);
  expect(primary.child.exitCode).toBeNull();
}, 180000);
