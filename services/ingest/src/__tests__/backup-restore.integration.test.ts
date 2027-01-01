import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  runMigrations,
  SecretsKey,
  sealInstanceId,
  waitForSchemaVersion,
} from "@openconditions/core/server";
import { ensureJournalEpoch } from "@openconditions/federation";
import { digestPayload, readRawPayload } from "@openconditions/ingest-framework";
import { storedPolicy, TEST_SECRETS_KEY } from "@openconditions/test-database";
import {
  assertPostgisProfile,
  POSTGIS_IMAGES,
  postgisProfile,
} from "@openconditions/test-database/profile";
import postgres from "postgres";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildDailyArchive, pruneWithdrawnArchives } from "../pipeline/archive-build.js";
import { createRawArchive } from "../raw/archive.js";
import { checkIngestSecrets } from "../secrets-boot.js";
import { writeSiteReadings } from "./helpers/flow-series.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

/**
 * Runs the commands of docs/backup-restore-upgrade.md, read from the guide
 * itself, on a populated database: the backup, the preparation of an empty
 * database, the restore as the ingest role and the comparison of the counts.
 * Then does what the services do at their start on the restored copy.
 */

const GUIDE = new URL("../../../../docs/backup-restore-upgrade.md", import.meta.url);
const FEDERATION = "openconditions_federation";
const INGEST = "openconditions_ingest";
const NOW = "2026-09-06T10:00:00.000Z";
const SOURCE = "de-autobahn-events";
const KEPT = `oc:situation:${SOURCE}:kept`;

const resources = new AsyncDisposableStack();
afterAll(() => resources.disposeAsync(), 30_000);

let dir: string;
let guide: string;
let container: StartedTestContainer;

/** The one fenced block of the guide, in `language`, that holds `text`. */
function block(language: string, text: string): string {
  const blocks = [...guide.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)]
    .filter((match) => match[1] === language && match[2]!.includes(text))
    .map((match) => match[2]!);
  if (blocks.length !== 1) throw new Error(`${blocks.length} ${language} blocks hold: ${text}`);
  return blocks[0]!;
}

const url = (database: string, user: string) =>
  `postgres://${user}:oc@${container.getHost()}:${container.getMappedPort(5432)}/${database}`;

function connect(database: string, user = "oc"): postgres.Sql {
  const sql = postgres(url(database, user), { max: 2, onnotice: () => {} });
  resources.defer(() => sql.end());
  return sql;
}

const migrate = (database: string) => runMigrations(url(database, INGEST));

const runNode = promisify(execFile);
async function federationAdmin(database: string, ...args: string[]) {
  const { stdout } = await runNode(
    process.execPath,
    [resolve(import.meta.dirname, "../../../federation/dist/admin.js"), ...args],
    { env: { DATABASE_URL: url(database, FEDERATION), OPENCONDITIONS_INSTANCE_ID: "test.local" } },
  );
  return stdout.trim();
}

async function erase(database: string, id: string) {
  expect(await federationAdmin(database, "erase", "situation", id)).toBe("erased");
}

/** Runs a shell block of the guide in the container, connected to `database` as the ingest role. */
async function shell(script: string, database: string) {
  return container.exec(["sh", "-ec", script], {
    workingDir: "/tmp",
    env: { PGHOST: "127.0.0.1", PGUSER: INGEST, PGPASSWORD: "oc", PGDATABASE: database },
  });
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "oc-restore-"));
  resources.defer(() => rm(dir, { recursive: true, force: true }));
  guide = await readFile(GUIDE, "utf8");
  const profile = postgisProfile();
  container = await new GenericContainer(POSTGIS_IMAGES[profile])
    .withEnvironment({ POSTGRES_DB: "oc", POSTGRES_USER: "oc", POSTGRES_PASSWORD: "oc" })
    .withCopyContentToContainer([
      { content: block("sql", "pg_export_snapshot"), target: "/tmp/backup.sql" },
      { content: block("sql", "\\gexec"), target: "/tmp/counts.sql" },
    ])
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  resources.defer(async () => {
    await container.stop();
  });
  const admin = connect("oc");
  await assertPostgisProfile(admin, profile, {
    fixture: "backup-restore.integration.test.ts",
    containerId: container.getId(),
  });

  // Roles belong to the server: the first database creates them, the second finds them.
  const prepare = block("sql", "CREATE EXTENSION postgis");
  await admin`CREATE DATABASE source TEMPLATE template0`;
  await admin`CREATE DATABASE restored TEMPLATE template0`;
  for (const database of ["source", "restored"]) {
    const script = database === "source" ? prepare : prepare.replace(/^CREATE ROLE .*\n/gm, "");
    const result = await container.exec([
      "sh",
      "-ec",
      `psql -X -v ON_ERROR_STOP=1 -U oc -d ${database} <<'SQL'\n${script}SQL`,
    ]);
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
  }
  for (const role of [INGEST, "openconditions_contributions", FEDERATION]) {
    await admin.unsafe(`ALTER ROLE ${role} PASSWORD 'oc'`);
  }
}, 120_000);

/** The shared index covers two stopped processes. Only the primary lost a file. */
async function captureVolumes(source: postgres.Sql) {
  const primary = join(dir, "primary");
  const heavy = join(dir, "heavy");
  const capture = async (dir: string, sourceId: string, fetchId: number, body: string) => {
    const raw = createRawArchive(source, { dir });
    const data = Buffer.from(body);
    const digest = digestPayload("https://fixture.invalid/feed", data);
    await raw.capture(
      { sourceId, fetchId, fetchedAt: new Date(NOW), tier: "hot", url: digest.url },
      data,
      digest,
    );
  };
  await capture(primary, "nl-ndw-events", 1, "lost");
  await capture(primary, "nl-ndw-events", 2, "kept");
  await capture(heavy, "nl-ndw-flow", 3, "heavy one");
  await capture(heavy, "nl-ndw-flow", 4, "heavy two");
  const [lost] = await source`SELECT storage_key FROM conditions.raw_payload WHERE fetch_id = 1`;
  await rm(join(primary, lost!.storage_key));

  return async (restored: postgres.Sql) => {
    const inventory = () =>
      restored.unsafe<{ source_id: string; storage_key: string }[]>(
        block("sql", "FROM conditions.raw_payload"),
      );
    const run = async (command: string) => {
      const [, ...args] = block("bash", command).trim().split(/\s+/);
      return runNode(process.execPath, args, {
        cwd: resolve(import.meta.dirname, "../.."),
        env: { DATABASE_URL: url("restored", INGEST), OPENCONDITIONS_RAW_DIR: primary },
      });
    };
    expect((await run("forget-missing nl-ndw-events\n")).stdout).toContain(
      "would forget 1 payload",
    );
    expect(await inventory()).toHaveLength(4);
    expect((await run("forget-missing nl-ndw-events --apply")).stdout).toContain(
      "forgot 1 payload",
    );
    const held = await inventory();
    const bodies = await Promise.all(
      held.map(async (row) => {
        const volume = row.source_id === "nl-ndw-events" ? primary : heavy;
        return (await readRawPayload(volume, row.storage_key)).toString();
      }),
    );
    expect(bodies.sort()).toEqual(["heavy one", "heavy two", "kept"]);
  };
}

it("restores a populated instance with the guide's commands", async () => {
  const key = SecretsKey.parse(TEST_SECRETS_KEY);
  await migrate("source");
  const source = connect("source", INGEST);
  await sealInstanceId(source, "test.local");
  await checkIngestSecrets(source, key);
  // A registered direct feed can have files on a stopped volume.
  await source`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, country,
      operator, license, attribution, cadence_sec, freshness_window_sec, effective_policy)
    VALUES (${SOURCE}, 'roads', 'autobahn', 'events', 'bulk', 'authoritative', 'DE',
      'Autobahn GmbH', 'DL-DE-BY-2.0', 'Autobahn GmbH', 60, 300, ${source.json(storedPolicy())})`;
  await writeSituations(source, SOURCE, [
    situationDraft("kept"),
    situationDraft("ended"),
    situationDraft("earlier"),
    situationDraft("later"),
  ]);
  const owner = connect("source");
  await owner`CREATE VIEW public.closures AS SELECT id FROM conditions.situation`;

  // A volume snapshot predates an erasure already applied in the database backup.
  const archive = await buildDailyArchive(source, { now: () => new Date(NOW), outputDir: dir });
  const dated = archive!.situation.path;
  const olderFile = await readFile(dated);
  // The actual service role requests cleanup without access to the documents.
  const grants = async (db: postgres.Sql) =>
    db`SELECT
      has_function_privilege(${FEDERATION}, 'conditions.request_raw_purges(text[])', 'EXECUTE') AS purge,
      has_function_privilege('openconditions_contributions', 'conditions.request_raw_purges(text[])', 'EXECUTE') AS unrelated,
      has_column_privilege(${FEDERATION}, 'conditions.importer_checkpoint', 'data', 'SELECT') AS read,
      has_column_privilege(${FEDERATION}, 'conditions.importer_checkpoint', 'data', 'UPDATE') AS write`;
  const expected = [{ purge: true, unrelated: false, read: false, write: false }];
  expect(await grants(source)).toEqual(expected);
  await erase("source", `oc:situation:${SOURCE}:earlier`);
  expect(await pruneWithdrawnArchives(source, dir)).toBe(1);
  const later = `oc:situation:${SOURCE}:later`;
  const checkVolumes = await captureVolumes(source);
  const site = { type: "Point" as const, coordinates: [6.8, 51.2] as [number, number] };
  await writeSiteReadings(
    source,
    "de-flow",
    [{ site: "a", geometry: site, at: NOW, speed: 80 }],
    NOW,
  );
  // Contributions imports both halves at boot. Encrypted placeholder text won't open as a key.
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  const sealed = key.seal(pair.privateKey, {
    table: "issuer_key",
    column: "private_key",
    row: "k1",
  });
  await source`
    INSERT INTO conditions.issuer_key ${source({
      key_id: "k1",
      public_key: pair.publicKey,
      private_key_ciphertext: Buffer.from(sealed.ciphertext),
      private_key_iv: Buffer.from(sealed.iv),
      private_key_tag: Buffer.from(sealed.tag),
      not_before: new Date(),
      not_after: new Date(Date.now() + 7 * 86_400_000),
    })}`;
  await source`
    INSERT INTO conditions.reporter (key_id, pub_jwk, reputation_alpha, reputation_beta,
      entitlement_expires_at, created_at, last_active_at)
    VALUES ('r1', '{"kty":"EC"}', 3, 1, now() + interval '1 year', now(), now())`;
  const epoch = await ensureJournalEpoch(source, { now: NOW });

  const backup = await shell(block("bash", "backup.sql"), "source");
  expect(backup).toMatchObject({ exitCode: 0, stderr: "" });
  // Written after the snapshot: neither the dump nor its counts hold it.
  await source`DELETE FROM conditions.reporter`;
  await erase("source", later);
  await federationAdmin("source", "block", "blocked.example");

  const restored = connect("restored", INGEST);
  expect(
    await restored`SELECT rolsuper, has_database_privilege(current_database(), 'CREATE') AS can_create
    FROM pg_roles WHERE rolname = current_user`,
  ).toEqual([{ rolsuper: false, can_create: false }]);
  const restoreCommand = block("bash", "pg_restore");
  const restore = await shell(restoreCommand, "restored");
  expect(restore).toMatchObject({ exitCode: 0, stderr: "" });
  const compare = await shell(block("bash", "diff "), "restored");
  expect(compare).toMatchObject({ exitCode: 0, output: "" });
  const counts = (await shell("cat openconditions.counts", "restored")).stdout.split("\n");
  expect(counts).toEqual(
    expect.arrayContaining([
      "situation|4",
      "situation_revision|3",
      "observation|1",
      "issuer_key|1",
      "reporter|1",
    ]),
  );

  // The original database and an unrelated owner's dependent view survive.
  expect(await owner`SELECT id FROM public.closures WHERE id = ${KEPT}`).toEqual([{ id: KEPT }]);
  // A second restore over the data stops and leaves it alone.
  const targetOwner = connect("restored");
  await targetOwner`CREATE VIEW public.closures AS SELECT id FROM conditions.situation`;
  expect((await shell(restoreCommand, "restored")).exitCode).not.toBe(0);
  expect((await shell(block("bash", "diff "), "restored")).exitCode).toBe(0);

  expect(await targetOwner`SELECT id FROM public.closures WHERE id = ${KEPT}`).toEqual([
    { id: KEPT },
  ]);

  // Replay decisions as the service roles before starting ingest or serving files.
  await restored.unsafe(block("sql", "grant_consumer_roles"));
  expect((await restored`DELETE FROM conditions.reporter WHERE key_id = 'r1'`).count).toBe(1);
  expect(await federationAdmin("restored", "blocked")).not.toContain("blocked.example");
  await federationAdmin("restored", "block", "blocked.example");
  expect(await federationAdmin("restored", "blocked")).toContain("blocked.example");
  expect(await grants(restored)).toEqual(expected);
  await erase("restored", later);
  const cutoff = async () =>
    restored`SELECT active, include_cache, generation, completed_at FROM conditions.raw_purge
              WHERE source_id = ${SOURCE} AND role = 'primary'`;
  const pending = await cutoff();
  expect(pending).toMatchObject([{ active: true, include_cache: true, completed_at: null }]);
  expect(
    await restored`SELECT tombstone_reason, record->'headline' AS headline
    FROM conditions.situation WHERE id = ${later}`,
  ).toEqual([{ tombstone_reason: "rights_revoked", headline: null }]);
  expect(
    await restored`SELECT 1 FROM conditions.situation_revision WHERE situation_id = ${later}`,
  ).toHaveLength(0);
  // The restored notes are of other files than the one put back from before both erasures.
  expect(await restored`SELECT key FROM conditions.archive_erasure`).not.toHaveLength(0);
  await writeFile(dated, olderFile);
  expect(await pruneWithdrawnArchives(restored, dir)).toBe(2);
  await checkVolumes(restored);

  // The ingest service's start: another id or key is refused, the original ones open everything.
  await migrate("restored");
  await expect(sealInstanceId(restored, "other.local")).rejects.toThrow(/sealed in conditions/);
  await expect(checkIngestSecrets(restored, SecretsKey.parse("c3".repeat(32)))).rejects.toThrow(
    /wrong key/,
  );
  await sealInstanceId(restored, "test.local");
  await checkIngestSecrets(restored, key);

  // It granted the other services their access again.
  await waitForSchemaVersion(connect("restored", "openconditions_contributions"), {
    timeoutMs: 5_000,
  });

  // The next complete poll knows the restored records, and withdraws the one that ended.
  const read = (sql: postgres.Sql) =>
    sql`SELECT record, revision FROM conditions.situation WHERE id = ${KEPT}`;
  expect(await read(restored)).toEqual(await read(source));
  const poll = await writeSituations(
    restored,
    SOURCE,
    [
      situationDraft("kept"),
      // In words of its own: a new id that says what an erased record said is taken for it.
      situationDraft("new", { headline: [{ lang: "de", text: "Neu" }] }),
    ],
    "2026-09-06T10:01:00.000Z",
  );
  expect(poll.counts.situation).toMatchObject({ created: 1, unchanged: 1, withdrawn: 1 });

  // Neither lift can acknowledge work that the volume worker has yet to do.
  expect(await federationAdmin("restored", "lift", later)).toContain("lifted");
  expect(await cutoff()).toEqual(pending);
  expect(await federationAdmin("restored", "lift", `oc:situation:${SOURCE}:earlier`)).toContain(
    "lifted",
  );
  expect(await cutoff()).toEqual(pending.map((row) => ({ ...row, active: false })));

  // The federation journal notices the new database by itself.
  const next = await ensureJournalEpoch(restored, { now: NOW });
  expect(next).toMatchObject({ started: true, reason: "database-replaced" });
  expect(next.epoch).not.toBe(epoch.epoch);
}, 120_000);

it("reports a dump that failed", async () => {
  await container.exec(["mkdir", "-p", "/tmp/failing/openconditions.dump"]);
  const failed = await shell(`cd failing; cp ../*.sql .; ${block("bash", "backup.sql")}`, "source");
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stderr).toContain("pg_dump failed");
}, 60_000);
