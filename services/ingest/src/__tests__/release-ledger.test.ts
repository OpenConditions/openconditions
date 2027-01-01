import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slotAgreement } from "@openconditions/importer-contract";
import { expect, it } from "vitest";
import { entryOf, writeArtifact } from "../../tools/build-importers.js";
import { releaseArtifacts } from "../importers/artifacts.js";
import { SLOTS } from "../importers/registry.js";
import { createImporterRunner } from "../importers/runner.js";
import { releaseCatalog } from "../releases/catalog.js";
import { CORE_VERSION } from "../releases/host.js";
import { testImporters } from "./helpers/importers.js";
import { CATALOGUE } from "./helpers/instance.js";
import { bodyOf, given, ledgerFeeds, ledgerRun } from "./helpers/ledger-run.js";
import { pinDirectory, releaseInventory } from "./helpers/qualify.js";
import { memoryRelease, servedBy, TestPublisher } from "./helpers/releases.js";
import { feed, key, slot } from "./helpers/river.js";
import type { Call, SlotEntry } from "./ledger/entry.js";
import { SLOT_LEDGER } from "./ledger/ledger.js";

const irve = "charging/irve";
const preceding = { [irve]: SLOT_LEDGER[irve]! as SlotEntry & { full: Call } };
const crossing = {
  kind: "situations",
  full: {
    feed: "lu-bridge-events",
    at: "2026-10-06T02:45:56Z",
    payloads: { main: Buffer.from("007|A 7|6.1|49.7") },
    gives: { situations: 1 },
  },
} as const;

it("runs a new ordinary family and a parser backport with the earlier pin's own fixtures, then requires retirement", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "oc-ledger-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  expect(SLOTS.has(key)).toBe(false);
  const source = testImporters();
  onTestFinished(() => source.close());
  const original = await readFile((await source.artifact(irve)).path);
  const irveReader = { family: irve, slots: servedBy(irve), code: original };
  const first = memoryRelease(1, { readers: [irveReader], files: CATALOGUE });
  const publisher = new TestPublisher();
  const previous = await publisher.publish(first);
  const slots = [{ slot: key, modes: ["full" as const], decoders: [], plan: false }];
  const river = await writeArtifact({
    family: key,
    entry: entryOf(join(import.meta.dirname, "importers/river.ts")),
    directory,
    name: () => "river.mjs",
    slots,
  });
  const code = Buffer.from(original.toString().replaceAll("adresse_station", "adresse_du_site"));
  expect(code.equals(original)).toBe(false);
  const next = memoryRelease(2, {
    readers: [
      { ...irveReader, code },
      { family: key, code: await readFile(river.path), slots },
    ],
    files: {
      ...CATALOGUE,
      "feeds/roads/lu.jsonc": JSON.stringify({
        $schema: "../schema/roads.schema.json",
        feeds: [feed],
      }),
    },
    over: {
      ordinary: [{ slot: key, products: ["events"] }],
      slots: { ...first.manifest.slots, [key]: slotAgreement(slot) },
    },
  });
  const published = await publisher.publish(next, { previous });
  const open = async (release: typeof first, bundle: typeof published) => {
    const archived = await pinDirectory(
      bundle,
      { sequence: release.manifest.sequence, digest: release.digest, core: CORE_VERSION },
      directory,
    );
    const runner = createImporterRunner({ artifacts: releaseArtifacts(archived) });
    onTestFinished(() => runner.close());
    return { runner, feeds: ledgerFeeds(await releaseCatalog(archived)) };
  };
  const now = await open(next, published);
  const added = await ledgerRun(now.runner, key, crossing, now.feeds);
  expect(given((await added.full()).output)).toEqual({ situations: 1 });
  await expect(added.full({ main: Buffer.from("<html>login</html>") })).rejects.toThrow();
  const current = { ...preceding, [key]: crossing };
  expect([...releaseInventory(next.manifest, current, {}).slots.keys()].sort()).toEqual([
    irve,
    key,
  ]);
  const earlier = await open(first, previous);
  expect([...releaseInventory(first.manifest, preceding, {}).slots.keys()]).toEqual([irve]);
  expect(() => releaseInventory(first.manifest, current, {})).toThrow(/river/);
  expect(() => releaseInventory(next.manifest, preceding, {})).toThrow(/river/);
  expect(() =>
    releaseInventory(first.manifest, preceding, {
      "roads/osm-extract-ways": { body: Buffer.from(""), gives: 0 },
    }),
  ).toThrow(/osm-extract/);
  const old = await ledgerRun(earlier.runner, irve, preceding[irve], earlier.feeds);
  const fixed = await ledgerRun(now.runner, irve, preceding[irve], now.feeds);
  const oldResult = await old.full();
  const renamed = Buffer.from(
    bodyOf("charging/irve-static.csv").toString().replace("adresse_station", "adresse_du_site"),
  );
  const newResult = await fixed.full({ ...preceding[irve].full.payloads, main: renamed });
  expect(given(oldResult.output)).toEqual({ features: 5, observations: 4, offers: 1 });
  expect(newResult.output.features).toEqual(oldResult.output.features);
  expect((await fixed.status(newResult.statusIndex!)).output.observations).toEqual(
    (await old.status(oldResult.statusIndex!)).output.observations,
  );
  await expect(
    publisher.publish(memoryRelease(3, { readers: [irveReader] }), { previous: published }),
  ).rejects.toThrow(/river/);
  await expect(
    publisher.publish(
      memoryRelease(3, {
        readers: [irveReader],
        over: { retirements: [{ kind: "slot", id: key, reason: "retired" }] },
      }),
      { previous: published },
    ),
  ).resolves.toBeDefined();
}, 30000);
