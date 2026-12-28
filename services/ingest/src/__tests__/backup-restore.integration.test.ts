import { readFile } from "node:fs/promises";
import {
  runMigrations,
  SecretsKey,
  sealInstanceId,
  waitForSchemaVersion,
} from "@openconditions/core/server";
import { ensureJournalEpoch } from "@openconditions/federation";
import { TEST_SECRETS_KEY } from "@openconditions/test-database";
import {
  assertPostgisProfile,
  POSTGIS_IMAGES,
  postgisProfile,
} from "@openconditions/test-database/profile";
import postgres from "postgres";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vitest";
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
const INGEST = "openconditions_ingest";
const NOW = "2026-09-06T10:00:00.000Z";
const SOURCE = "de-autobahn-events";
const KEPT = `oc:situation:${SOURCE}:kept`;

const resources = new AsyncDisposableStack();
afterAll(() => resources.disposeAsync(), 30_000);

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

function connect(database: string, user = "oc"): postgres.Sql {
  const url = `postgres://${user}:oc@${container.getHost()}:${container.getMappedPort(5432)}/${database}`;
  const sql = postgres(url, { max: 2, onnotice: () => {} });
  resources.defer(() => sql.end());
  return sql;
}

const migrate = (database: string) =>
  runMigrations(
    `postgres://${INGEST}:oc@${container.getHost()}:${container.getMappedPort(5432)}/${database}`,
  );

/** Runs a shell block of the guide in the container, connected to `database` as the ingest role. */
async function shell(script: string, database: string) {
  return container.exec(["sh", "-ec", script], {
    workingDir: "/tmp",
    env: { PGHOST: "127.0.0.1", PGUSER: INGEST, PGPASSWORD: "oc", PGDATABASE: database },
  });
}

beforeAll(async () => {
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
  await connect("source").unsafe(prepare);
  await connect("restored").unsafe(prepare.replace(/^CREATE ROLE .*\n/gm, ""));
  for (const role of [INGEST, "openconditions_contributions"]) {
    await admin.unsafe(`ALTER ROLE ${role} PASSWORD 'oc'`);
  }
}, 120_000);

it("restores a populated instance with the guide's commands", async () => {
  const key = SecretsKey.parse(TEST_SECRETS_KEY);
  await migrate("source");
  const source = connect("source", INGEST);
  await sealInstanceId(source, "test.local");
  await checkIngestSecrets(source, key);
  await writeSituations(source, SOURCE, [situationDraft("kept"), situationDraft("ended")]);
  const site = { type: "Point" as const, coordinates: [6.8, 51.2] as [number, number] };
  await writeSiteReadings(
    source,
    "de-flow",
    [{ site: "a", geometry: site, at: NOW, speed: 80 }],
    NOW,
  );
  const sealed = key.seal("private key", {
    table: "issuer_key",
    column: "private_key",
    row: "k1",
  });
  await source`
    INSERT INTO conditions.issuer_key ${source({
      key_id: "k1",
      public_key: Buffer.from("public key"),
      private_key_ciphertext: Buffer.from(sealed.ciphertext),
      private_key_iv: Buffer.from(sealed.iv),
      private_key_tag: Buffer.from(sealed.tag),
      not_before: new Date(),
      not_after: new Date(Date.now() + 86_400_000),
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

  const restoreCommand = block("bash", "pg_restore");
  const restore = await shell(restoreCommand, "restored");
  expect(restore).toMatchObject({ exitCode: 0, stderr: "" });
  const compare = await shell(block("bash", "diff "), "restored");
  expect(compare).toMatchObject({ exitCode: 0, output: "" });
  const counts = (await shell("cat openconditions.counts", "restored")).stdout.split("\n");
  expect(counts).toEqual(
    expect.arrayContaining(["situation|2", "observation|1", "issuer_key|1", "reporter|1"]),
  );

  // A second restore over the data stops and leaves it alone.
  expect((await shell(restoreCommand, "restored")).exitCode).not.toBe(0);
  expect((await shell(block("bash", "diff "), "restored")).exitCode).toBe(0);

  // The ingest service's start: another id or key is refused, the original ones open everything.
  const restored = connect("restored", INGEST);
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
    [situationDraft("kept"), situationDraft("new")],
    "2026-09-06T10:01:00.000Z",
  );
  expect(poll.counts.situation).toMatchObject({ created: 1, unchanged: 1, withdrawn: 1 });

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
