import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRelease, UnsupportedRelease } from "@openconditions/importer-contract";
import { expect, it } from "vitest";
import journal from "../../../../packages/core/drizzle/meta/_journal.json" with { type: "json" };
import versions from "../../core-versions.json" with { type: "json" };
import { verifyArtifact } from "../importers/artifacts.js";
import { feedIdsOf, releaseCatalog } from "../releases/catalog.js";
import { assertMatrix, CORE_VERSION, EXECUTION, readPins } from "../releases/host.js";
import { HOST_SUPPORT, hostSupport } from "../releases/release.js";
import { CATALOGUE } from "./helpers/instance.js";
import {
  checkCatalogue,
  pinDirectory,
  qualificationLedger,
  qualificationRelease,
} from "./helpers/qualify.js";
import { memoryRelease, servedBy, TestPublisher } from "./helpers/releases.js";

it("requalifies a pin by its exact manifest on one later patch, without qualifying a rebuild or another host", () => {
  const make = (code: string) =>
    memoryRelease(2, {
      readers: [
        { family: "charging/irve", code: Buffer.from(code), slots: servedBy("charging/irve") },
      ],
    });
  const pin = make("reader");
  const core = "2.0.1";
  const pins = [{ core, digest: pin.digest }];
  expect(() => parseRelease(pin.bytes, hostSupport(core, []))).toThrow(UnsupportedRelease);
  expect(parseRelease(pin.bytes, hostSupport(core, pins)).sequence).toBe(2);
  expect(() => parseRelease(make("other").bytes, hostSupport(core, pins))).toThrow(
    UnsupportedRelease,
  );
  expect(() => parseRelease(pin.bytes, hostSupport("2.0.2", pins))).toThrow(UnsupportedRelease);
  expect(() => parseRelease(pin.bytes, { ...hostSupport(core, pins), capabilities: [] })).toThrow(
    /need status/,
  );
});

it("gives each version of Core one schema and one set of execution rules", () => {
  // A release names the version alone, so an entry of a released one never changes:
  // a migration or other rules take a new version, here and in package.json.
  const last = versions.at(-1);
  expect(last).toEqual({
    version: CORE_VERSION,
    execution: EXECUTION,
    schema: journal.entries.at(-1)?.when,
  });
  const ordered = versions.map(({ version }) => version.split(".").map(Number));
  for (const [at, next] of ordered.slice(1).entries()) {
    const step = next.map((part, i) => part - ordered[at]![i]!).find((by) => by !== 0);
    expect(step).toBeGreaterThan(0);
  }
});

it("qualifies only the supported Core patch and checks catalogue identities against resolved files", async () => {
  const candidate = memoryRelease(3, {
    readers: [
      { family: "charging/irve", code: Buffer.from("one"), slots: servedBy("charging/irve") },
    ],
    files: CATALOGUE,
  });
  expect(() => assertMatrix(candidate.manifest)).not.toThrow();
  for (const testedHosts of [["2.0.0"], [HOST_SUPPORT.core, "2.0.0"]]) {
    expect(() => assertMatrix({ ...candidate.manifest, testedHosts })).toThrow(/qualification/);
  }
  await expect(checkCatalogue(candidate)).rejects.toThrow(/feed identities/);
  const feedIds = feedIdsOf(await releaseCatalog(candidate));
  expect(feedIds).toContain("fr-irve-charging");
  await expect(
    checkCatalogue({ ...candidate, manifest: { ...candidate.manifest, feedIds } }),
  ).resolves.toBeDefined();
});

it("checks each supported pin against the archive and the patch that reruns it", async ({
  onTestFinished,
}) => {
  const release = memoryRelease(4, {
    readers: [
      { family: "charging/irve", code: Buffer.from("reader"), slots: servedBy("charging/irve") },
    ],
  });
  const bundle = await new TestPublisher().publish(release);
  const directory = await mkdtemp(join(tmpdir(), "oc-pin-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const pin = { sequence: 4, core: HOST_SUPPORT.core, digest: release.digest };
  expect(() => readPins([pin, pin])).toThrow();
  expect(() => readPins([{ ...pin, core: "2.0.0" }])).toThrow();
  expect(() => readPins([{ ...pin, digest: "*" }])).toThrow();
  for (const other of [
    { ...pin, sequence: 3 },
    { ...pin, digest: "b".repeat(64) },
  ]) {
    await expect(pinDirectory(bundle, other, directory)).rejects.toThrow(/pin/);
  }
  await expect(pinDirectory({ ...bundle, content: new Map() }, pin, directory)).rejects.toThrow(
    /missing/,
  );
  const installed = await pinDirectory(bundle, pin, directory);
  expect(installed.digest).toBe(release.digest);
  await verifyArtifact(await installed.locate(installed.manifest.artifacts[0]!));
  expect(await installed.read("importers/charging-irve.mjs")).toEqual(Buffer.from("reader"));
});

it("never falls back to checkout fixtures for an unknown or ambiguous release", async () => {
  await expect(qualificationRelease({ OPENCONDITIONS_QUALIFY_PIN: "0" })).rejects.toThrow(
    /unknown importer pin/,
  );
  await expect(
    qualificationRelease({
      OPENCONDITIONS_QUALIFY_PIN: "1",
      OPENCONDITIONS_QUALIFY_RELEASE: "built",
    }),
  ).rejects.toThrow(/name one/);
  await expect(qualificationRelease({ OPENCONDITIONS_QUALIFY_RELEASE: "" })).rejects.toThrow(
    /name one/,
  );
});

it("requires the archived release's exact ledger revision, even for an otherwise valid archive", async ({
  onTestFinished,
}) => {
  const release = memoryRelease(7, {
    readers: [
      { family: "charging/irve", code: Buffer.from("one"), slots: servedBy("charging/irve") },
    ],
  });
  const root = await mkdtemp(join(tmpdir(), "oc-fixtures-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const fixtures = join(root, "services/ingest/src/__tests__/ledger");
  await mkdir(fixtures, { recursive: true });
  await writeFile(
    join(fixtures, "ledger.ts"),
    'export const SLOT_LEDGER = {"charging/irve":{kind:"features"}}; export const AUXILIARY_LEDGER={}; export const OTHER_DECODERS={};',
  );
  await writeFile(join(root, "revision"), "f".repeat(40));
  const env = { OPENCONDITIONS_QUALIFY_PIN: "7", OPENCONDITIONS_QUALIFY_FIXTURES: root };
  await expect(qualificationLedger(release, { OPENCONDITIONS_QUALIFY_PIN: "7" })).rejects.toThrow(
    /fixtures/,
  );
  await expect(qualificationLedger(release, env)).rejects.toThrow(/revision/);
  await writeFile(join(root, "revision"), "0".repeat(40));
  const archive = await qualificationLedger(release, env);
  expect(Object.keys(archive.SLOT_LEDGER)).toEqual(["charging/irve"]);
  expect(Object.keys(archive.AUXILIARY_LEDGER)).toEqual([]);
});
