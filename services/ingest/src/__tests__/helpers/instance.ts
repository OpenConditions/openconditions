/** An instance of a test's own: a database, an image release and a publisher. Test-only. */

import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type IngestRole,
  SecretsKey,
  sealInstanceId,
  sealSecretsKeyCheck,
} from "@openconditions/core/server";
import { auxiliaryAgreement, type ReleaseManifest } from "@openconditions/importer-contract";
import { createTestDatabase, TEST_SECRETS_KEY } from "@openconditions/test-database";
import { parse as parseJsonc } from "jsonc-parser";
import { INGEST_DOMAINS, slotOf } from "../../domains.js";
import type { InstalledArtifact } from "../../importers/artifacts.js";
import { AUXILIARY } from "../../importers/registry.js";
import type { ImporterRunner } from "../../importers/runner.js";
import type { InstanceContext } from "../../instance/basis.js";
import type { Change } from "../../instance/configuration.js";
import { InstanceOperations } from "../../instance/operations.js";
import { settleInstance } from "../../instance/settle.js";
import { ExecutionCache } from "../../releases/store.js";
import { TRUST_ROOT } from "../../releases/trust.js";
import { memoryRelease, servedBy, TestPublisher, type TestReader } from "./releases.js";

export const INSTANCE = "test.example.org";
export const WHO = { actor: "cli:test", reason: "a test" };
export const IRVE = "fr-irve-charging";
export const MINETUR = "es-minetur-fuel";
export const GEONET = "nz-geonet-quakes";
export const PARKREG = "no-vegvesen-parking";

const repoFile = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../../../${path}`, import.meta.url)), "utf8");

/** The repo's own definitions of the feeds the tests select. */
export const CATALOGUE: Readonly<Record<string, string>> = Object.fromEntries([
  ...["charging/fr", "fuel/es", "hazards/nz", "parking/no"].map((file) => [
    `feeds/${file}.jsonc`,
    repoFile(`feeds/${file}.jsonc`),
  ]),
  ...INGEST_DOMAINS.flatMap(({ resolvers = [] }) =>
    resolvers.map(({ id, snapshot }) => [`snapshots/${id}.json`, JSON.stringify(snapshot)]),
  ),
]);

const reader = (family: string, slot: string, code: string): TestReader => ({
  family,
  code: Buffer.from(code),
  slots: servedBy(slot),
});

/** One reader for each feed of {@link CATALOGUE}, each a few bytes that name it. */
export const readers = (over: Readonly<Record<string, TestReader>> = {}): TestReader[] =>
  Object.values({
    irve: reader("charging/irve", "charging/irve", "irve 1"),
    minetur: reader("fuel/registers", "fuel/minetur", "minetur 1"),
    geonet: reader("hazards/geonet", "hazards/geonet", "geonet 1"),
    parkreg: reader("parking/parkreg", "parking/vegvesen-parkreg", "parkreg 1"),
    ...over,
  });

/** The one feed of a catalogue file as a definition of the instance's own, with `over` in place of what it says. */
export function ownDefinition(path: string, over: object = {}) {
  const [, domain = "", region = ""] = /^feeds\/(.+)\/(.+)\.jsonc$/.exec(path) ?? [];
  const { feeds } = parseJsonc(CATALOGUE[path] ?? "", [], { allowTrailingComma: true }) as {
    feeds: object[];
  };
  return { domain, region, definition: { ...feeds[0], ...over } };
}

export const irveReader = (code: string) => reader("charging/irve", "charging/irve", code);

/** Model a checkpoint whose version is owned solely by the reader. Restore the host check after each test. */
export function readerOwnedCheckpoint() {
  const { state } = slotOf({ id: GEONET, domain: "hazards", format: "geonet" });
  if (!state?.checked) throw new Error("expected a host-checked GeoNet checkpoint");
  Reflect.deleteProperty(state, "checked");
  return () => void Object.assign(state, { checked: true });
}

/** GeoNet's reader with other versions of its state. */
export function geonetReader(
  code: string,
  state: { version: number; reads: number[] },
): TestReader {
  const known = reader("hazards/geonet", "hazards/geonet", code);
  return { ...known, slots: known.slots.map((slot) => ({ ...slot, state })) };
}

export const testRelease = (
  sequence: number,
  parts: {
    readers?: readonly TestReader[];
    files?: Readonly<Record<string, string>>;
    over?: Partial<ReleaseManifest>;
  } = {},
) =>
  memoryRelease(sequence, {
    readers: parts.readers ?? readers(),
    files: { ...CATALOGUE, ...parts.files },
    ...(parts.over ? { over: parts.over } : {}),
  });

/** An independently scheduled reader with no feed slots of its own. */
export const osmRelease = (sequence: number, version = sequence) => {
  const auxiliary = Object.fromEntries(
    [...AUXILIARY]
      .filter(([operation]) => operation.family === "osm")
      .map(([operation, key]) => [key, auxiliaryAgreement(operation)]),
  );
  return testRelease(sequence, {
    readers: readers({
      osm: {
        family: "roads/osm",
        slots: [],
        auxiliary: Object.keys(auxiliary),
        code: Buffer.from(`ways ${version}`),
      },
    }),
    over: { auxiliary },
  });
};

/**
 * A runner that runs nothing and says every reader serves what it should, but
 * for `broken`; `tried` is told of each before.
 */
export function tryingRunner(
  broken: ReadonlyMap<string, string> = new Map(),
  tried: (artifact: InstalledArtifact) => Promise<void> = async () => {},
): ImporterRunner {
  const unused = async (): Promise<never> => {
    throw new Error("nothing is decoded here");
  };
  const runner: ImporterRunner = {
    artifact: unused,
    with: (artifacts) => ({ ...runner, artifact: (family) => artifacts.current(family) }),
    probe: async (artifact: InstalledArtifact) => {
      await tried(artifact);
      const problem = broken.get(artifact.family);
      if (problem !== undefined) throw new Error(problem);
      return { served: artifact.slots, auxiliary: artifact.auxiliary ?? [] };
    },
    run: unused,
    refuse: () => {},
    children: () => ({ small: [], large: [], stream: [] }),
    close: async () => {},
  };
  return runner;
}

/** An instance whose image release is installed, with its operations. */
export async function testInstance(
  opts: { image?: ReturnType<typeof testRelease>; settled?: false } = {},
) {
  const db = await createTestDatabase({ pool: { max: 6 } });
  const directory = await mkdtemp(join(tmpdir(), "oc-instance-"));
  const publisher = new TestPublisher();
  const root = join(directory, "root.json");
  await writeFile(root, publisher.trustRoot);
  await sealInstanceId(db.sql, INSTANCE);
  await sealSecretsKeyCheck(db.sql, SecretsKey.parse(TEST_SECRETS_KEY));
  /** What the image's own readers would be run from; nothing here runs them. */
  const placed = <T extends ReturnType<typeof testRelease>>(release: T): T => ({
    ...release,
    locate: async (artifact: ReleaseManifest["artifacts"][number]) => ({
      ...artifact,
      path: "/nowhere",
    }),
  });
  const ctx: InstanceContext & { image: ReturnType<typeof testRelease> } = {
    sql: db.sql,
    instanceId: INSTANCE,
    secretsKey: SecretsKey.parse(TEST_SECRETS_KEY),
    image: placed(opts.image ?? testRelease(1)),
    cache: new ExecutionCache(join(directory, "importers")),
    importers: tryingRunner(),
    env: { NODE_ENV: "test", [TRUST_ROOT]: root },
    preflightMs: 1_500,
  };
  const operations = new InstanceOperations(ctx);
  if (opts.settled !== false) await settleInstance(ctx);
  return {
    ctx,
    db,
    sql: db.sql,
    directory,
    publisher,
    placed,
    operations,
    /** Previews a change and applies exactly that, its code and cost accepted unless told otherwise. */
    async apply(
      change: Change,
      options: { code?: "approved" | "none"; cost?: "accepted" | "none" } = {},
    ) {
      const preview = await operations.preview(change);
      const { code = [], to } = preview.release ?? {};
      return operations.apply({
        ...WHO,
        change,
        expected: preview,
        ...(code.length > 0 && options.code !== "none"
          ? { code: { publisher: to?.publisher ?? "", digests: code.map(({ digest }) => digest) } }
          : {}),
        ...(preview.capacity?.uncertain.length && options.cost !== "none"
          ? { uncertainCost: true as const }
          : {}),
      });
    },
    /** Approves feeds as the installed catalogue has them. */
    async approve(...ids: string[]) {
      return this.apply({ feeds: Object.fromEntries(ids.map((id) => [id, {}])) });
    },
    /** A role held by a process that is not there, for as long as the test runs. */
    async hold(role: IngestRole) {
      await db.sql`
        INSERT INTO conditions.ingest_role_lease
          (role, incarnation, holder, compatibility, acquired_at, expires_at)
        VALUES (${role}, 1, 'test', 'test', now(), now() + interval '1 day')
        ON CONFLICT (role) DO UPDATE SET released_at = NULL, expires_at = excluded.expires_at`;
      return { role, holder: "test", incarnation: 1 };
    },
    async release(role: IngestRole) {
      await db.sql`UPDATE conditions.ingest_role_lease SET released_at = now() WHERE role = ${role}`;
    },
    async close() {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export type TestInstance = Awaited<ReturnType<typeof testInstance>>;
