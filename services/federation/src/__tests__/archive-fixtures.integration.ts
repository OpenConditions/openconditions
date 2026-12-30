import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runMigrations, SecretsKey } from "@openconditions/core/server";
import { loadActiveKeys, maintainInstanceKey, type RecordFilter } from "@openconditions/federation";
import type { RecordClass } from "@openconditions/model";
import { type ArchivableRecord, recordArchiveBuffer } from "@openconditions/publishers";
import { ensurePostgis, TEST_SECRETS_KEY } from "@openconditions/test-database";
import postgres from "postgres";
import { resolveFederationSettings } from "../config.js";
import { PeerBook } from "../peer-book.js";
import { build } from "../server.js";
import { dedicatedServer } from "./dedicated-database.integration.js";
import { actor, network, peer } from "./peering-fixtures.js";

export const A = "a.example.org";
export const D = "d.example.org";

function archiveFiles(sqlA: postgres.Sql, archiveDir: string) {
  /** Serves A's archive directory, as the operator's file server does; `alter` tampers. */
  const archiveServer =
    (alter: (bytes: Buffer) => Buffer = (b) => b): typeof fetch =>
    async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.host !== A || !url.pathname.startsWith("/archive/")) {
        return new Response("", { status: 404 });
      }
      const file = path.join(archiveDir, decodeURIComponent(path.basename(url.pathname)));
      return new Response(new Uint8Array(alter(await readFile(file))), { status: 200 });
    };

  async function writeArchive(builtAt: string, situations: ArchivableRecord[]): Promise<void> {
    const day = builtAt.slice(0, 10);
    for (const cls of ["situation", "feature", "offer", "observation"] as RecordClass[]) {
      const records = cls === "situation" ? situations : [];
      const name = `archive-${cls}-${day}.parquet`;
      const content = recordArchiveBuffer(cls, records, builtAt);
      await writeFile(path.join(archiveDir, name), content);
      const bytes = content.byteLength;
      const sha256 = createHash("sha256").update(content).digest("hex");
      await sqlA`
        INSERT INTO conditions.archive_file (record_class, file_name, sha256, bytes, built_at)
        VALUES (${cls}, ${name}, ${sha256}, ${bytes}, ${builtAt})
        ON CONFLICT (record_class) DO UPDATE SET file_name = excluded.file_name,
          sha256 = excluded.sha256, bytes = excluded.bytes, built_at = excluded.built_at`;
    }
  }

  return { archiveServer, writeArchive };
}

export type ArchiveFixture = Awaited<ReturnType<typeof createArchiveFixture>>;

/** A publishes its archive and D pulls it. Each suite controls the records and the negotiation. */
export async function createArchiveFixture(
  resources: AsyncDisposableStack,
  suite: "archive" | "reconcile" | "foreign-format",
  filter: RecordFilter,
  protocolVersion?: string,
) {
  const { server, verify } = await dedicatedServer(resources, "a");
  const admin = postgres(`${server}/a`, { max: 1 });
  try {
    await verify(admin, `${suite}.integration.test.ts`);
    await admin.unsafe("CREATE DATABASE d");
  } finally {
    await admin.end();
  }
  await ensurePostgis(`${server}/a`);
  await ensurePostgis(`${server}/d`);
  await runMigrations(`${server}/a`);
  await runMigrations(`${server}/d`);
  const sqlA = postgres(`${server}/a`, { max: 4, onnotice: () => {} });
  resources.defer(() => sqlA.end());
  const sqlD = postgres(`${server}/d`, { max: 4, onnotice: () => {} });
  resources.defer(() => sqlD.end());
  const archiveDir = await mkdtemp(path.join(tmpdir(), `oc-${suite}-test-`));
  resources.defer(() => rm(archiveDir, { recursive: true, force: true }));

  const now = new Date().toISOString();
  const secrets = SecretsKey.parse(TEST_SECRETS_KEY);
  await maintainInstanceKey(sqlA, secrets, now, A);
  await maintainInstanceKey(sqlD, secrets, now, D);
  const [keyA] = await loadActiveKeys(sqlA, secrets, now);
  const [keyD] = await loadActiveKeys(sqlD, secrets, now);
  if (!keyA || !keyD) throw new Error("expected both peers to have active keys");

  const envA = {
    OPENCONDITIONS_FEDERATION_ENABLED: "true",
    OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    OPENCONDITIONS_INSTANCE_ID: A,
    OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify(actor(A, protocolVersion)),
    OPENCONDITIONS_FEDERATION_PEERS: JSON.stringify([peer(D, keyD)]),
    OPENCONDITIONS_FEDERATION_ARCHIVE_URL: `https://${A}/archive`,
  };
  const envD = {
    OPENCONDITIONS_FEDERATION_ENABLED: "true",
    OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
    OPENCONDITIONS_INSTANCE_ID: D,
    OPENCONDITIONS_FEDERATION_ACTOR: JSON.stringify(actor(D, protocolVersion)),
    OPENCONDITIONS_FEDERATION_PEERS: JSON.stringify([peer(A, keyA, { pull: { filter } })]),
  };
  const appA = await build({ sql: sqlA, env: envA, logger: false });
  resources.defer(() => appA.close());
  const settingsD = resolveFederationSettings(envD);
  const peersD = await PeerBook.load(sqlD, settingsD.peers);
  const appD = await build({ sql: sqlD, env: envD, logger: false, peers: peersD });
  resources.defer(() => appD.close());
  const fetchImpl = network({ [A]: () => appA, [D]: () => appD });
  return {
    sqlA,
    sqlD,
    keyA,
    keyD,
    settingsD,
    peersD,
    now,
    fetchImpl,
    ...archiveFiles(sqlA, archiveDir),
  };
}
