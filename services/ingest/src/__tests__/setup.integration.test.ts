import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { promises as fs, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { expectedSchemaVersion, recordErasure, SecretsKey } from "@openconditions/core/server";
import { createFetchState, PUN_HOST } from "@openconditions/ingest-framework";
import {
  acceptSource,
  createTestDatabase,
  createTestRole,
  TEST_SECRETS_KEY,
  type TestDatabase,
} from "@openconditions/test-database";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { claimRole, releaseRole } from "../authority/lease.js";
import { qualifications } from "../capacity/trials.js";
import { credentialSource } from "../credentials/source.js";
import type { InstanceContext } from "../instance/basis.js";
import { readBasis } from "../instance/basis.js";
import { InstanceOperations } from "../instance/operations.js";
import { settleInstance } from "../instance/settle.js";
import { readRoleView } from "../instance/view.js";
import { runSetup } from "../ops/instance-setup.js";
import { recoveryLines, statusLines } from "../ops/instance-text.js";
import { createRoleState, type RunDeps, runSource } from "../pipeline/run.js";
import { confirmVolumeDestroyed, pendingPurges, purgeForbiddenRaw } from "../raw/purge.js";
import { ExecutionCache } from "../releases/store.js";
import { SECTIONS } from "../setup/contents.js";
import { openSetup } from "../setup/file.js";
import { admitWork, testAuthority } from "./helpers/authority.js";
import {
  CATALOGUE,
  GEONET,
  INSTANCE,
  IRVE,
  MINETUR,
  osmRelease,
  readers,
  type TestInstance,
  testInstance,
  testRelease,
  tryingRunner,
  WHO,
} from "./helpers/instance.js";
import { ACCOUNT, KEYED, keyedFiles } from "./helpers/keyed.js";
import { servedBy } from "./helpers/releases.js";
import { testStorage } from "./helpers/storage.js";

const RECOVERY = SecretsKey.parse("5e".repeat(32));
const OTHER_KEY = SecretsKey.parse("ab".repeat(32));
const SECRETS = { user: "someone@example.test", password: "password-51a9" };
const [KEYED_FEED] = KEYED;
const PEER = "peer.example.org";
const ERASED = `oc:situation:${INSTANCE}:erased-1`;
const CONFIRMED = { previousStopped: true, restrictionsCurrent: true };

let t: TestInstance;
let directory: string;
const databases: TestDatabase[] = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "oc-setup-"));
  t = await testInstance({ image: testRelease(3, { files: keyedFiles() }) });
}, 60_000);
afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
  await t?.close();
  await rm(directory, { recursive: true, force: true });
});

/** An instance with a decision of every kind an export keeps. */
async function setUp() {
  await t.apply({
    feeds: {
      [IRVE]: { cadence: { status: 900 } },
      [GEONET]: { role: "heavy" },
      [MINETUR]: {},
      [KEYED_FEED]: {},
    },
    release: { pinned: true },
    capacity: { databaseBytes: 2e11, area: [8, 49, 9, 50] },
  });
  await t.operations.setCredentials({ ...WHO, account: ACCOUNT, values: SECRETS });
  await t.operations.deny({ ...WHO, ids: [MINETUR], uses: ["display", "redistribute"] });
  const now = new Date().toISOString();
  await recordErasure(t.sql, ERASED, now);
  await t.sql`INSERT INTO conditions.block_list VALUES ('blocked-reporter', 'spam', ${now}, 'operator')`;
  await t.sql`INSERT INTO conditions.federation_blocklist VALUES ('bad.example.org', 'spam', ${now}, 'op')`;
  await t.sql`
    INSERT INTO conditions.source_authority (source_id, logical_id, origin, chosen_at, chosen_by)
    VALUES ('de-other-events', 'de-other-events', ${PEER}, ${now}, 'operator')`;
  await t.sql`
    INSERT INTO conditions.federation_settings (actor, peers)
    VALUES (${t.sql.json({ instanceId: INSTANCE })}, ${t.sql.json([{ instanceId: PEER, pinnedKeys: ["z6Mk"] }])})`;
}

const exported = async () => (await t.operations.exportSetup(RECOVERY)).file;

/** A deployment of the same instance with a database nobody used, like the one that was lost but for `over`. */
async function blank(over: Partial<InstanceContext> = {}) {
  const db = await createTestDatabase({ empty: true, pool: { max: 4 } });
  databases.push(db);
  await db.sql`CREATE EXTENSION postgis`;
  const volumes = await mkdtemp(join(directory, "volumes-"));
  const ctx: InstanceContext = {
    ...t.ctx,
    sql: db.sql,
    cache: new ExecutionCache(join(volumes, "importers")),
    env: {
      ...t.ctx.env,
      OPENCONDITIONS_RAW_DIR: join(volumes, "raw"),
      OPENCONDITIONS_ARCHIVE_DIR: join(volumes, "archive"),
    },
    ...over,
  };
  const operations = new InstanceOperations(ctx);
  return {
    ctx,
    db,
    sql: db.sql,
    operations,
    restore: (file: Uint8Array, more: object = {}) =>
      operations.restoreSetup({
        ...WHO,
        file,
        recoveryKey: RECOVERY,
        databaseUrl: db.url,
        ...more,
      }),
  };
}

const save = (operations: InstanceOperations, out: string) =>
  runSetup(
    {
      args: ["export"],
      options: { out },
      env: { OPENCONDITIONS_RECOVERY_KEY: "5e".repeat(32) },
      operations,
      who: () => WHO,
      say: () => {},
      decided: () => 0,
      misused: (message) => {
        throw new Error(message);
      },
    },
    t.db.url,
  );

describe("a stopped migration", () => {
  it("authenticates the file and matches the receipt and every protected section after drain", async () => {
    const path = join(directory, "setup");
    await save(t.operations, path);
    const stale = readFileSync(path);
    await t.approve(IRVE);
    const beforeErasure = join(directory, "before");
    await save(t.operations, beforeErasure);
    await recordErasure(t.sql, ERASED, new Date().toISOString());
    const current = join(directory, "current");
    await save(t.operations, current);
    const noReceipt = await exported();
    const migrate = (file: Uint8Array, recoveryKey = RECOVERY) =>
      t.operations.migrateSetup({ ...WHO, databaseUrl: t.db.url, file, recoveryKey });
    await expect(migrate(readFileSync(current), OTHER_KEY)).rejects.toThrow();
    await expect(migrate(readFileSync(current))).rejects.toThrow(/drain/);
    await t.sql.end();
    await expect(migrate(noReceipt)).rejects.toThrow(/receipt/);
    await expect(migrate(stale)).rejects.toThrow(/receipt/);
    await expect(migrate(readFileSync(beforeErasure))).rejects.toThrow(/erasures/);
    expect(await migrate(readFileSync(current))).toMatchObject({
      action: "setup-migrate",
      outcome: "committed",
      result: { applied: 0 },
    });
  });
});

describe("a setup export", () => {
  it("does not acknowledge an export killed between the write and verification", async () => {
    const path = join(directory, "interrupted");
    const preload = join(directory, "stop.mjs");
    await writeFile(
      preload,
      `
      import {promises as fs} from "node:fs";
      const write = fs.writeFile;
      fs.writeFile = async (...args) => {
        await write(...args);
        if (args[0] === process.env.TEST_OUTPUT) process.kill(process.pid, "SIGKILL");
      };
    `,
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        preload,
        resolve(import.meta.dirname, "../../dist/instance.js"),
        "setup",
        "export",
        "--out",
        path,
        "--reason",
        "crash test",
      ],
      {
        cwd: directory,
        env: {
          ...t.ctx.env,
          DATABASE_URL: t.db.url,
          OPENCONDITIONS_INSTANCE_ID: INSTANCE,
          OPENCONDITIONS_SECRETS_KEY: TEST_SECRETS_KEY,
          OPENCONDITIONS_RECOVERY_KEY: "5e".repeat(32),
          OPENCONDITIONS_STATE_DIR: directory,
          TEST_OUTPUT: path,
        },
      },
    );
    let log = "";
    child.stderr.on("data", (bytes) => {
      log += bytes;
    });
    expect(await once(child, "close"), log).toEqual([null, "SIGKILL"]);
    expect((await openSetup(RECOVERY, readFileSync(path))).header.instance).toBe(INSTANCE);
    expect((await t.operations.status()).setup).toBeUndefined();
    await save(t.operations, join(directory, "retry"));
    expect((await t.operations.status()).setup?.current).toBe(true);
  }, 60_000);

  it("only acknowledges a verified new file and preserves it when recording fails", async () => {
    const path = join(directory, "occupied");
    await writeFile(path, "old file");
    await expect(save(t.operations, path)).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(path, "utf8")).toBe("old file");
    expect((await t.operations.status()).setup).toBeUndefined();

    const full = vi
      .spyOn(fs, "writeFile")
      .mockRejectedValueOnce(Object.assign(new Error("full"), { code: "ENOSPC" }));
    try {
      await expect(save(t.operations, join(directory, "full"))).rejects.toMatchObject({
        code: "ENOSPC",
      });
    } finally {
      full.mockRestore();
    }
    expect((await t.operations.status()).setup).toBeUndefined();
    const unconfirmed = join(directory, "unconfirmed");
    await t.sql`ALTER TABLE conditions.instance_decision
      ADD CONSTRAINT refuse_receipt CHECK (action <> 'setup-export')`;
    await expect(save(t.operations, unconfirmed)).rejects.toThrow(/receipt/);
    const copy = await openSetup(RECOVERY, readFileSync(unconfirmed));
    expect(copy.header.instance).toBe(INSTANCE);
    expect((await t.operations.status()).setup).toBeUndefined();
    await t.sql`ALTER TABLE conditions.instance_decision DROP CONSTRAINT refuse_receipt`;

    const next = join(directory, "new");
    await save(t.operations, next);
    const { header, digest } = await openSetup(RECOVERY, readFileSync(next));
    expect((await t.operations.status()).setup).toEqual({
      current: true,
      revision: header.revision,
      exportedAt: header.exportedAt,
    });
    expect((await t.operations.decisions())[0]).toMatchObject({
      action: "setup-export",
      review: { digest, exportedAt: header.exportedAt },
    });
  });

  it("replays a denial and erasure committed after the snapshot, including earlier starts", async () => {
    await t.approve(IRVE);
    const id = `oc:situation:${INSTANCE}:later`;
    let overlap!: Date;
    const path = join(directory, "copy");
    await t.sql.begin(async (prior) => {
      const [row] = await prior<{ at: Date }[]>`SELECT now() AS at`;
      overlap = row!.at;
      let changed = false;
      const concurrent = new Proxy(t.sql, {
        get(target, key) {
          if (key !== "begin") return Reflect.get(target, key);
          return async (...args: unknown[]) => {
            const value = await Reflect.apply(target.begin, target, args);
            if (!changed && typeof args[0] === "string" && args[0].includes("READ ONLY")) {
              changed = true;
              await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
              await recordErasure(prior, id, overlap.toISOString());
            }
            return value;
          };
        },
      });
      await save(new InstanceOperations({ ...t.ctx, sql: concurrent }), path);
      expect(changed).toBe(true);
    });
    const copy = readFileSync(path);
    const { header } = await openSetup(RECOVERY, copy);
    expect(Date.parse(header.exportedAt)).toBeLessThanOrEqual(overlap.getTime());
    expect((await t.operations.status()).setup).toMatchObject({
      exportedAt: header.exportedAt,
      current: false,
    });
    const recovered = await blank();
    await recovered.restore(copy);
    expect((await recovered.operations.status()).recovery?.exportedAt).toBe(header.exportedAt);
    expect((await readBasis(recovered.ctx)).stored.approvals.get(IRVE)?.review).not.toBeNull();
    for (let pass = 0; pass < 2; pass++) {
      await recovered.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
      await recovered.operations.repeatErasures([id], WHO);
    }
    await recovered.operations.resume({ ...WHO, ...CONFIRMED });
    expect((await readBasis(recovered.ctx)).stored.approvals.get(IRVE)?.review).toBeNull();
    expect(await recovered.sql`SELECT 1 FROM conditions.federation_tombstone`).toHaveLength(1);
  }, 120_000);
  it("reaches back before a transaction another service's role has under way", async () => {
    const [federation, ingest] = [await createTestRole(t.db), await createTestRole(t.db)];
    await t.sql.unsafe(`GRANT USAGE ON SCHEMA conditions TO "${ingest.name}";
      GRANT SELECT ON ALL TABLES IN SCHEMA conditions TO "${ingest.name}"`);
    const [theirs, ours] = [postgres(federation.url, { max: 1 }), postgres(ingest.url, { max: 2 })];
    try {
      await theirs.begin(async (tx) => {
        const [row] = await tx<{ at: Date }[]>`SELECT now() AS at`;
        await tx`SELECT pg_sleep(0.2)`;
        const { exportedAt } = await new InstanceOperations({ ...t.ctx, sql: ours }).exportSetup(
          RECOVERY,
        );
        expect(Date.parse(exportedAt)).toBeLessThanOrEqual(row!.at.getTime());
      });
    } finally {
      await Promise.all([theirs.end(), ours.end()]);
      await t.sql.unsafe(`DROP OWNED BY "${ingest.name}"`);
      await Promise.all([federation.drop(), ingest.drop()]);
    }
  });
  it("holds what was decided, no secret in clear, and grows with nothing that feeds send", async () => {
    await setUp();
    const small = await t.operations.exportSetup(RECOVERY);
    expect(small.counts).toMatchObject({
      settings: 4,
      approvals: 4,
      credentials: 2,
      erasures: 1,
      reporterBlocks: 1,
      peerBlocks: 1,
      origins: 1,
      federation: 1,
    });
    // A history of polls, cells and quotas changes nothing of it.
    await t.sql`
      INSERT INTO conditions.source_poll_attempt (source, attempted_at, outcome, network_validated)
      SELECT ${IRVE}, now(), 'changed', true FROM generate_series(1, 5000)`;
    await t.sql`
      INSERT INTO conditions.on_demand_fetch (source_id, cell, status, answer)
      SELECT ${IRVE}, 'c' || i, 'fresh', 'complete' FROM generate_series(1, 5000) i`;
    await t.sql`
      INSERT INTO conditions.provider_account (key, opened_at, requests)
      SELECT 'p' || i, now(), 1 FROM generate_series(1, 2000) i`;
    const large = await t.operations.exportSetup(RECOVERY);
    expect(large.counts).toEqual(small.counts);
    expect(Math.abs(large.file.length - small.file.length)).toBeLessThan(200);

    const text = small.file.toString("utf8");
    const { contents } = await openSetup(RECOVERY, small.file);
    const plain = JSON.stringify(contents);
    for (const secret of Object.values(SECRETS)) {
      expect(text).not.toContain(secret);
      expect(plain).not.toContain(secret);
    }
    expect((await t.operations.status()).setup).toBeUndefined();
    await save(t.operations, join(directory, "copy"));
    expect((await t.operations.status()).setup).toMatchObject({ current: true });
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["commercial"] });
    expect((await t.operations.status()).setup).toMatchObject({ current: false });
  });

  it("qualifies a matching revision after independent trust and peer decisions", async () => {
    await setUp();
    await save(t.operations, join(directory, "copy"));
    const before = await t.operations.status();
    await t.operations.import(await t.publisher.publish(testRelease(4)), WHO);
    await t.sql`DELETE FROM conditions.federation_blocklist`;
    const now = await t.operations.status();
    expect(now.trust).toBeDefined();
    expect(now.revision).toBe(before.revision);
    expect(recoveryLines(now).join(" ")).toMatch(/revision .*trust, blocks and erasures/);
  }, 60_000);

  it("names each table it keeps, and none of what was collected or is made up again", async () => {
    const tables = (
      await t.sql<{ name: string }[]>`
        SELECT c.relname AS name FROM pg_class c
         WHERE c.relnamespace = 'conditions'::regnamespace AND c.relkind IN ('r', 'p')
           AND NOT c.relispartition ORDER BY 1`
    ).map(({ name }) => name);
    const kept = new Set<string>(Object.values(SECTIONS).map(({ table }) => table));
    // A new table has to be put on one side or the other.
    expect(tables.filter((name) => !kept.has(name))).toMatchSnapshot();
  });

  it("is refused once it was changed, cut short, made with another key, or is another instance's", async () => {
    await setUp();
    const file = await exported();
    const empty = await blank();
    const edited = (change: (value: Record<string, unknown>) => void) => {
      const value = JSON.parse(file.toString("utf8"));
      change(value);
      return Buffer.from(JSON.stringify(value));
    };
    const flipped = (text: unknown) => {
      const bytes = Buffer.from(text as string, "base64");
      bytes[10] = (bytes[10] as number) ^ 1;
      return bytes.toString("base64");
    };
    const damaged: [string, Buffer, RegExp][] = [
      ["cut short", file.subarray(0, file.length / 2), /cut short/],
      ["no export", Buffer.from("{}"), /no setup export this version/],
      ["changed contents", edited((v) => (v["contents"] = flipped(v["contents"]))), /was changed/],
      [
        "another date",
        edited((v) => (v["exportedAt"] = "2026-01-01T00:00:00.000Z")),
        /was changed/,
      ],
      ["another revision", edited((v) => (v["revision"] = 99)), /was changed/],
      ["another instance", edited((v) => (v["instance"] = "x.example.org")), /was changed/],
      ["another schema", edited((v) => (v["schema"] = 1)), /was changed/],
    ];
    for (const [what, bytes, why] of damaged) {
      await expect(empty.operations.verifySetup(RECOVERY, bytes), what).rejects.toThrow(why);
      await expect(empty.restore(bytes), what).rejects.toThrow(why);
    }
    await expect(empty.operations.verifySetup(OTHER_KEY, file)).rejects.toThrow(
      /made with another recovery key/,
    );
    await expect(t.operations.exportSetup(t.ctx.secretsKey)).rejects.toThrow(
      /is the instance's secrets key/,
    );
    const elsewhere = await blank({ instanceId: "other.example.org" });
    expect((await elsewhere.operations.verifySetup(RECOVERY, file)).problems).toMatchObject([
      { code: "instance" },
    ]);
    await expect(elsewhere.restore(file)).rejects.toThrow(/is the setup of test\.example\.org/);
    const wrong = await blank({ secretsKey: OTHER_KEY });
    await expect(wrong.restore(file)).rejects.toThrow(/sealed with another secrets key/);
    // None of it left a trace: not even a schema.
    for (const { sql } of [empty, elsewhere, wrong]) {
      const [schema] = await sql`SELECT to_regnamespace('conditions') AS name`;
      expect(schema).toEqual({ name: null });
    }
  }, 60_000);
});

/**
 * What operators keep outlives the version that made it. `first-release.setup` is an
 * export as the first release writes it, and every later version has to restore it: it
 * is made again (`UPDATE_CONTRACTS=1`) only as long as that release is not out.
 */
describe("the export a released version made", () => {
  const released = new URL("./fixtures/setups/first-release.setup", import.meta.url);

  it("is restored whole by this one, whatever its schema has beside that", async () => {
    if (process.env["UPDATE_CONTRACTS"] === "1") {
      if (process.env["CI"]) throw new Error("UPDATE_CONTRACTS is refused under CI");
      await setUp();
      await t.apply({ release: { pinned: false } });
      await writeFile(released, await exported());
    }
    const file = readFileSync(released);
    const { header } = await openSetup(RECOVERY, file);
    expect(header.schema).toBeLessThanOrEqual(expectedSchemaVersion().when);
    const { ctx, sql, operations, restore } = await blank();
    expect(await restore(file)).toMatchObject({ problems: [], installed: { sequence: 3 } });

    const { stored, configuration, installed } = await readBasis(ctx);
    expect([...configuration.feeds.keys()].sort()).toEqual(
      [MINETUR, IRVE, GEONET, KEYED_FEED].sort(),
    );
    expect(configuration.feeds.get(IRVE)?.cadence).toEqual({ status: 900 });
    expect(configuration.feeds.get(GEONET)?.role).toBe("heavy");
    expect(configuration.capacity).toEqual({ databaseBytes: 2e11, area: [8, 49, 9, 50] });
    expect(stored.policies.get(MINETUR)?.policy.denied).toEqual(
      expect.arrayContaining(["display", "redistribute"]),
    );
    const feed = installed!.catalog.feeds.find(({ id }) => id === KEYED_FEED)!;
    expect(await credentialSource(sql, ctx).of(feed)).toMatchObject({
      [`${ACCOUNT}.password`]: SECRETS.password,
    });
    for (const table of ["federation_tombstone", "block_list", "federation_blocklist"]) {
      expect(await sql.unsafe(`SELECT 1 FROM conditions.${table}`), table).toHaveLength(1);
    }
    expect((await operations.status()).recovery).toMatchObject({ state: "held" });
  }, 60_000);
});

describe("the raw files of a heavy process whose database is lost", () => {
  /** Restores the setup of an instance that erased a record, and asks for every volume there is. */
  async function restoredAfter(worker: boolean) {
    await t.approve(IRVE);
    await recordErasure(t.sql, `oc:feature:${IRVE}:gone`, new Date().toISOString());
    if (worker) {
      const owner = await claimRole(t.sql, { role: "heavy", holder: "w", compatibility: "test" });
      await releaseRole(t.sql, owner!);
    }
    const restored = await blank();
    await restored.restore(await exported());
    const dir = restored.ctx.env["OPENCONDITIONS_RAW_DIR"]!;
    await mkdir(dir, { recursive: true });
    const purge = () =>
      purgeForbiddenRaw(restored.sql, { dir, role: "primary", now: new Date() }).then(
        ({ pending }) => pending.map(({ sourceId, role }) => [sourceId, role]),
      );
    return { ...restored, purge };
  }

  it("are asked for until they are deleted or their volume is gone", async () => {
    const { sql, operations, purge } = await restoredAfter(true);
    expect(await purge()).toEqual([[IRVE, "heavy"]]);
    await operations.resume({ ...WHO, ...CONFIRMED });
    expect(await purge()).toEqual([[IRVE, "heavy"]]);
    expect(await confirmVolumeDestroyed(sql, "heavy", new Date())).toEqual([IRVE]);
    // Nobody is asked again for a volume that is gone, unless another process ran since.
    await operations.repeatErasures([`oc:feature:${IRVE}:another`], WHO);
    expect(await purge()).toEqual([]);
    await claimRole(sql, { role: "heavy", holder: "w", compatibility: "test" });
    await operations.repeatErasures([`oc:feature:${IRVE}:third`], WHO);
    expect(await pendingPurges(sql)).toContainEqual(expect.objectContaining({ role: "heavy" }));
  }, 60_000);

  it("are not asked for where no such process ever ran", async () => {
    const { purge } = await restoredAfter(false);
    expect(await purge()).toEqual([]);
  }, 60_000);

  it("are remembered when a backup of the restored database is restored in turn", async () => {
    const { sql, operations, purge } = await restoredAfter(true);
    await operations.resume({ ...WHO, ...CONFIRMED });
    await sql`SELECT conditions.after_restore('again', now())`;
    expect(await purge()).toEqual([[IRVE, "heavy"]]);
  }, 60_000);
});

describe("a restore", () => {
  it("tries the pin on this host even while held, and rechecks the heavy reader before resume", async () => {
    await t.apply({ feeds: { [GEONET]: { role: "heavy" } }, release: { pinned: true } });
    const broken = new Map([["hazards/geonet", "cannot start here"]]);
    const target = await blank({ importers: tryingRunner(broken) });
    const result = await target.restore(await exported());
    expect(result.installed).toBeUndefined();
    expect(result.notInstalled).toContain("cannot start here");
    expect((await target.operations.status()).recovery?.holds).toContain("release");
    broken.clear();
    const change = { release: { digest: t.ctx.image!.digest, pinned: true } };
    const expected = await target.operations.preview(change);
    expect((await target.operations.apply({ ...WHO, change, expected })).outcome).toBe("committed");
    broken.set("hazards/geonet", "no longer starts");
    await expect(target.operations.resume({ ...WHO, ...CONFIRMED })).rejects.toThrow(
      /no longer starts/,
    );
    expect((await readBasis(target.ctx)).recovery?.resumedAt).toBeNull();
    broken.clear();
    const resumed = await target.operations.resume({ ...WHO, ...CONFIRMED });
    expect(resumed.result).toMatchObject({ waiting: expect.arrayContaining(["heavy"]) });
    expect((await readBasis(target.ctx)).stored.approvals.get(GEONET)?.blocked).toBeNull();
  }, 120_000);

  it("keeps the hold after a failed auxiliary trial even with no feeds selected", async () => {
    const target = await blank({
      image: t.placed(osmRelease(5)),
      importers: tryingRunner(new Map([["roads/osm", "OSM unavailable"]])),
    });
    const result = await target.restore(await exported());
    expect(result.installed).toBeUndefined();
    expect(result.notInstalled).toContain("OSM unavailable");
    expect((await target.operations.status()).recovery?.state).toBe("held");
  }, 60_000);

  it("refuses a restored workload that no longer fits, with the hold still in force", async () => {
    await t.approve(IRVE);
    const target = await blank();
    await target.restore(await exported());
    await target.sql`UPDATE conditions.instance_state SET capacity = '{"databaseBytes":1}'`;
    await expect(target.operations.resume({ ...WHO, ...CONFIRMED })).rejects.toThrow(/bytes/);
    expect((await readBasis(target.ctx)).recovery?.resumedAt).toBeNull();
  }, 60_000);

  it("rolls back release of the hold if committing approvals fails after a successful trial", async () => {
    await t.approve(IRVE);
    const target = await blank();
    await target.restore(await exported());
    await target.sql`ALTER TABLE conditions.source_approval
      ADD CONSTRAINT refuse_unblock CHECK (blocked IS NOT NULL)`;
    await expect(target.operations.resume({ ...WHO, ...CONFIRMED })).rejects.toThrow(
      /refuse_unblock/,
    );
    const held = await readBasis(target.ctx);
    expect(held.recovery?.resumedAt).toBeNull();
    expect(held.stored.approvals.get(IRVE)?.blocked).toBe("recovering");
    expect(await target.sql`SELECT 1 FROM conditions.dispatch_reservation`).toHaveLength(0);
    await target.sql`ALTER TABLE conditions.source_approval DROP CONSTRAINT refuse_unblock`;
    await target.operations.resume({ ...WHO, ...CONFIRMED });
    expect((await readBasis(target.ctx)).stored.approvals.get(IRVE)?.blocked).toBeNull();
  }, 60_000);

  it("brings every decision back into an empty database, held, and recovers no collected data", async () => {
    await setUp();
    const before = await readBasis(t.ctx);
    const file = await exported();
    const { operations, ctx, sql, restore } = await blank();
    const verified = await operations.verifySetup(RECOVERY, file);
    expect(verified).toMatchObject({ problems: [], needs: { peers: [PEER], logins: [] } });
    const restored = await restore(file);
    expect(restored).toMatchObject({ installed: { sequence: 3 }, review: [MINETUR] });

    const after = await readBasis(ctx);
    expect(after.configuration.feeds).toEqual(before.configuration.feeds);
    expect(after.configuration.pinned).toBe(true);
    expect(after.configuration.capacity).toEqual({ databaseBytes: 2e11, area: [8, 49, 9, 50] });
    for (const id of [IRVE, GEONET, KEYED_FEED]) {
      const [was, now] = [before, after].map(({ stored }) => stored.approvals.get(id)!);
      expect(now).toMatchObject({ epoch: was!.epoch, review: was!.review, blocked: "recovering" });
      expect(now!.generation).toBeGreaterThan(was!.generation);
    }
    expect(after.stored.policies.get(MINETUR)?.policy.denied).toEqual(["display", "redistribute"]);
    expect(after.revision.revision).toBeGreaterThan(before.revision.revision);
    expect((await sql`SELECT key_id FROM conditions.block_list`)[0]).toEqual({
      key_id: "blocked-reporter",
    });
    // An erasure stands as it did, and has no end either.
    expect(
      await sql`SELECT namespace, expires_at::text AS until FROM conditions.federation_tombstone`,
    ).toEqual([{ namespace: INSTANCE, until: "infinity" }]);
    const [origin] = await sql`SELECT origin, generation::int FROM conditions.source_authority`;
    expect(origin).toEqual({ origin: PEER, generation: 2 });
    for (const empty of ["source_poll_attempt", "provider_account", "source_publication"]) {
      const [left] = await sql`SELECT count(*)::int AS n FROM ${sql(`conditions.${empty}`)}`;
      expect([empty, left]).toEqual([empty, { n: 0 }]);
    }
    // Another history than the lost one, which peers tell by its epoch and its later start.
    const history = async (db: typeof sql) => {
      const [row] = await db<{ epoch: string; started_at: Date }[]>`
        SELECT epoch, started_at FROM conditions.federation_journal`;
      return row!;
    };
    const [lost, begun] = await Promise.all([history(t.sql), history(sql)]);
    expect(begun.epoch).not.toBe(lost.epoch);
    expect(begun.started_at.getTime()).toBeGreaterThan(lost.started_at.getTime());

    // Nothing is asked while it is held, whatever a process thinks.
    const authority = await testAuthority(sql);
    const view = await readRoleView(ctx, "primary");
    expect([view.held, view.plan.bulk]).toEqual([true, []]);
    const feed = after.installed!.catalog.feeds.find(({ id }) => id === IRVE)!;
    const admission = await admitWork(authority, {
      feed,
      purpose: "poll",
      at: new Date().toISOString(),
    });
    expect(admission).toEqual({ refused: { reason: "not_approved" } });
    // Starting the primary meanwhile changes none of it.
    await settleInstance(ctx);
    expect((await readRoleView(ctx, "primary")).held).toBe(true);
    expect((await operations.status()).recovery).toMatchObject({ state: "held" });
  }, 60_000);

  it("lets nothing go on before later denials are in and the earlier installation is stopped", async () => {
    await setUp();
    const file = await exported();
    // All of this happened after the export, on the installation that was lost then.
    await t.operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
    await t.operations.revokeCredentials({ ...WHO, account: ACCOUNT });
    const { operations, ctx, sql, restore } = await blank();
    await restore(file);
    expect((await readBasis(ctx)).stored.approvals.get(IRVE)?.review).not.toBeNull();

    await expect(
      operations.resume({ ...WHO, previousStopped: false, restrictionsCurrent: true }),
    ).rejects.toThrow(/two installations of one instance/);
    await expect(
      operations.resume({ ...WHO, previousStopped: true, restrictionsCurrent: false }),
    ).rejects.toThrow(/deny, revoke, erase and block again what was since then/);
    await operations.deny({ ...WHO, ids: [IRVE], uses: ["display"] });
    // Said where the guide has them checked, in the words the other commands use.
    const status = await operations.status();
    const denied = status.recovery?.products.flatMap(({ waiting }) => waiting);
    expect(denied?.find(({ id }) => id === IRVE)?.why).toBe("an operator denied it");
    expect(statusLines(status).join("\n")).toContain(
      `${IRVE}: waits for a review, as an operator denied it`,
    );
    await operations.revokeCredentials({ ...WHO, account: ACCOUNT });
    await operations.repeatErasures([`oc:situation:${INSTANCE}:erased-2`], WHO);
    await expect(operations.repeatErasures(["erased-3"], WHO)).rejects.toThrow(/by its full id/);
    const resumed = await operations.resume({ ...WHO, ...CONFIRMED });
    expect(resumed).toMatchObject({
      outcome: "committed",
      result: { feeds: [GEONET, KEYED_FEED] },
    });
    await expect(operations.resume({ ...WHO, ...CONFIRMED })).rejects.toThrow(/resumed already/);

    const { stored, recovery } = await readBasis(ctx);
    expect(recovery?.resumedAt).toBeInstanceOf(Date);
    expect(stored.approvals.get(IRVE)).toMatchObject({ review: null });
    expect(stored.approvals.get(GEONET)).toMatchObject({ blocked: null, delegated: true });
    const feed = (await readBasis(ctx)).installed!.catalog.feeds.find(
      ({ id }) => id === KEYED_FEED,
    )!;
    await expect(credentialSource(sql, ctx).of(feed)).rejects.toMatchObject({
      gap: { reason: "revoked" },
    });
    const [erased] = await sql`SELECT count(*)::int AS n FROM conditions.federation_tombstone`;
    expect(erased).toEqual({ n: 2 });
    const records = JSON.stringify(await operations.decisions(50));
    expect(records).not.toContain("erased-2");
  }, 60_000);

  it("asks no publisher while a request or a budget of before may still count, and says so per product", async () => {
    await setUp();
    const { operations, ctx, sql, restore } = await blank();
    await restore(await exported());
    await operations.resume({ ...WHO, ...CONFIRMED });
    const { plan } = await readRoleView(ctx, "primary");
    const feed = plan.bulk.find(({ id }) => id === KEYED_FEED)!;
    const poll = { feed, purpose: "poll" as const, at: new Date().toISOString() };
    const authority = await testAuthority(sql);
    const held = await admitWork(authority, poll);
    expect(held).toMatchObject({ refused: { reason: "outstanding" } });
    const { waitMs } = (held as { refused: { waitMs: number } }).refused;
    expect(waitMs).toBeGreaterThan(120_000);
    await sql`UPDATE conditions.dispatch_reservation SET reserved_at = now() - interval '1 hour',
                clear_at = now() - interval '1 second'`;
    expect(await admitWork(authority, poll)).toHaveProperty("permit");

    const rebuilding = (await operations.status()).recovery!;
    expect(rebuilding.state).toBe("rebuilding");
    const fuel = rebuilding.products.find(({ product }) => product === "fuel/fuel")!;
    expect(fuel).toMatchObject({
      state: "rebuilding",
      rebuilding: [KEYED_FEED],
      waiting: [{ id: MINETUR, why: "an operator denied it" }],
    });
    expect(rebuilding.lost.map(({ what }) => what).join("\n")).toMatch(
      /readings, rollups[\s\S]*crowd reports[\s\S]*do not repeat: nz-geonet-quakes/,
    );
    for (const feed of [IRVE, GEONET, KEYED_FEED]) await acceptSource(sql, feed, new Date());
    expect((await operations.status()).recovery).toMatchObject({ state: "complete" });
  }, 60_000);

  it("waits out a declared daily limit, and an hour of a longer interval, and says until when and why", async () => {
    const irve = "feeds/charging/fr.jsonc";
    const limited = CATALOGUE[irve]!.replace(
      '"tier": "aggregator",',
      '"tier": "aggregator", "requestLimits": { "perDay": 300 },',
    );
    await t.close();
    t = await testInstance({
      image: testRelease(3, { files: { ...keyedFiles(), [irve]: limited } }),
    });
    await setUp();
    await t.apply({ feeds: { [KEYED_FEED]: { cadence: { main: 7200 } } } });
    const { operations, ctx, sql, restore } = await blank();
    await restore(await exported());
    await operations.resume({ ...WHO, ...CONFIRMED });
    const { recovery } = await operations.status();
    const whyOf = (feed: string) =>
      recovery!.products.flatMap(({ waiting }) => waiting).find(({ id }) => id === feed)!.why;
    expect(whyOf(IRVE)).toMatch(/daily limit/);
    expect(whyOf(KEYED_FEED)).not.toMatch(/daily limit/);
    const saidOf = (feed: string) => new Date(whyOf(feed).split("asked again from ")[1]!);
    const said = saidOf(IRVE);
    const resumed = new Date(recovery!.resumedAt!);
    const midnight = new Date(resumed);
    midnight.setUTCHours(24, 0, 0, 0);
    expect(said.getTime()).toBeGreaterThanOrEqual(midnight.getTime());
    // Not a day from the restore for its daily files: the limit renews with the day.
    expect(said.getTime()).toBeLessThan(midnight.getTime() + 900_000);
    const [until] = await sql<{ at: Date }[]>`
      SELECT max(clear_at) AS at FROM conditions.dispatch_reservation WHERE source_id = ${IRVE}`;
    expect(until!.at).toEqual(said);
    // The operator asks it every two hours. After a loss an hour of that is enough.
    const [other] = await sql<{ waits: number }[]>`
      SELECT round(extract(epoch FROM clear_at - reserved_at))::int AS waits
        FROM conditions.dispatch_reservation WHERE source_id = ${KEYED_FEED}`;
    expect(other!.waits).toBe(3600);
    const { plan } = await readRoleView(ctx, "primary");
    const authority = await testAuthority(sql);
    const poll = (id: string) =>
      admitWork(authority, {
        feed: plan.bulk.find((f) => f.id === id)!,
        purpose: "poll",
        at: new Date().toISOString(),
      });
    const advance = async (id: string, seconds: number) => {
      await sql`UPDATE conditions.dispatch_reservation SET reserved_at=reserved_at-make_interval(secs=>${seconds}),
        clear_at=clear_at-make_interval(secs=>${seconds}) WHERE source_id=${id}`;
    };
    for (const id of [IRVE, KEYED_FEED]) {
      const left = (saidOf(id).getTime() - Date.now()) / 1000;
      await advance(id, left - 150);
      expect(await poll(id)).toMatchObject({ refused: { reason: "outstanding" } });
      expect((await qualifications(sql, [id])).size).toBe(0);
      expect(
        await sql`SELECT 1 FROM conditions.source_poll_attempt WHERE source=${id}`,
      ).toHaveLength(0);
      await advance(id, 151);
      expect(await poll(id)).toHaveProperty("permit");
    }
    expect(await sql`SELECT * FROM conditions.accepted_after_restore()`).toHaveLength(0);
  }, 60_000);

  it("keeps the first measured PUN pass for the end of the restored mirror account window", async () => {
    const id = "it-agid-pun-charging";
    const path = "feeds/charging/it.jsonc";
    await t.close();
    t = await testInstance({
      image: testRelease(3, {
        files: { [path]: readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8") },
        readers: readers({
          pun: {
            family: "charging/pun",
            code: Buffer.from("pun 1"),
            slots: servedBy("charging/pun"),
          },
        }),
      }),
    });
    await t.apply({ feeds: { [id]: {} }, capacity: { databaseBytes: 2e11 } });
    const { operations, ctx, sql, restore } = await blank();
    await restore(await exported());
    await operations.resume({ ...WHO, ...CONFIRMED });
    const feed = (await readRoleView(ctx, "primary")).plan.bulk.find((f) => f.id === id)!;
    vi.stubEnv("PUN_COORDINATION_DIR", join(directory, "pun"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const body = readFileSync(
      new URL("../../../../packages/charging/src/__tests__/fixtures/pun-uta.json", import.meta.url),
    );
    const file = {
      key: "pun/092090.json",
      size: body.length,
      md5: createHash("md5").update(body).digest("hex"),
    };
    const manifest = JSON.stringify({
      sources: { pun: { status: "ok", last_run: "2026-11-06T07:08:53Z", files: [file] } },
    });
    const calls: string[] = [];
    const deps: Omit<RunDeps, "now"> = {
      sql,
      authority: await testAuthority(sql),
      storage: await testStorage(sql),
      scheduled: true,
      roles: createRoleState(),
      fetchState: createFetchState(),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (input) => {
        const name = String(input).split("/").at(-1)!;
        calls.push(name);
        return new Response(name === "manifest.json" ? manifest : body);
      },
    };
    const tick = (now: string) => runSource(feed, { ...deps, now: () => now });
    const advance = async (hours: number) => {
      await sql`UPDATE conditions.dispatch_reservation SET reserved_at=reserved_at-make_interval(hours=>${hours}),
        clear_at=clear_at-make_interval(hours=>${hours}) WHERE source_id=${id}`;
      await sql`UPDATE conditions.provider_account SET opened_at=opened_at-make_interval(hours=>${hours}) WHERE key=${PUN_HOST}`;
    };
    await advance(1);
    expect(await tick("2026-11-06T13:00:00Z")).toMatchObject({
      refused: { reason: "outstanding" },
    });
    await advance(22);
    expect(await tick("2026-11-07T11:00:00Z")).toMatchObject({
      refused: { reason: "outstanding" },
    });
    expect(calls).toEqual([]);
    expect((await qualifications(sql, [id])).size).toBe(0);
    expect(await sql`SELECT 1 FROM conditions.source_poll_attempt WHERE source=${id}`).toHaveLength(
      0,
    );
    await advance(1);
    expect(await tick("2026-11-07T12:00:00Z")).toMatchObject({ outcome: "changed" });
    expect(calls).toEqual(["manifest.json", "092090.json", "manifest.json"]);
    expect((await qualifications(sql, [id])).get(id)?.state).toBe("qualified");
    expect(await tick("2026-11-07T13:00:00Z")).toMatchObject({ notDue: true });
    expect(calls).toHaveLength(3);
  }, 60_000);

  it("does not ask for a feed that served nothing before either", async () => {
    const flow = "fi-fintraffic-flow";
    await t.close();
    t = await testInstance({
      image: testRelease(3, {
        files: {
          "feeds/roads/fi.jsonc": readFileSync(
            new URL("../../../../feeds/roads/fi.jsonc", import.meta.url),
            "utf8",
          ),
        },
        readers: readers({
          sensors: {
            family: "roads/sensors",
            code: Buffer.from("sensors 1"),
            slots: servedBy("roads/fintraffic-tms"),
          },
        }),
      }),
    });
    // It measures at points, of which routing takes nothing.
    await t.apply({ feeds: { [flow]: { options: { uses: ["routing"] } } } });
    const { operations, ctx, restore } = await blank();
    await restore(await exported());
    const blocked = async () => (await readBasis(ctx)).stored.approvals.get(flow)?.blocked;
    expect(await blocked()).toBe("unused");
    await operations.resume({ ...WHO, ...CONFIRMED });
    expect(await blocked()).toBe("unused");
    expect((await readRoleView(ctx, "primary")).plan.bulk).toEqual([]);
  }, 60_000);

  it("is taken only by a database and volumes that hold nothing", async () => {
    await setUp();
    const file = await exported();
    const used = await blank();
    await used.restore(file);
    // A second one over the first, and one over an installation that merely started.
    await expect(used.restore(file)).rejects.toThrow(/the database is not empty/);
    const started = await testInstance({ image: testRelease(3, { files: keyedFiles() }) });
    try {
      await expect(
        started.operations.restoreSetup({
          ...WHO,
          file,
          recoveryKey: RECOVERY,
          databaseUrl: started.db.url,
        }),
      ).rejects.toThrow(/the database is not empty \(importer_release/);
    } finally {
      await started.close();
    }
    const old = await blank();
    const raw = old.ctx.env["OPENCONDITIONS_RAW_DIR"] as string;
    await mkdir(raw, { recursive: true });
    await writeFile(join(raw, "a.zst"), gzipSync("old"));
    await expect(old.restore(file)).rejects.toThrow(/still hold files of before the loss/);
  }, 60_000);

  it("takes a volume it cannot look into for none that is empty, and touches no database then", async () => {
    await setUp();
    const file = await exported();
    const places: [string, (path: string) => Promise<unknown>][] = [
      ["a file in its place", (path) => writeFile(path, "old data")],
      ["a path that leads through a file", (path) => writeFile(join(path, ".."), "old data")],
      ["a directory of somebody else", (path) => mkdir(path, { mode: 0o000 })],
      [
        "a hidden file",
        async (path) => {
          await mkdir(path);
          await writeFile(join(path, ".a.zst"), "old data");
        },
      ],
    ];
    for (const [what, put] of places) {
      for (const variable of ["OPENCONDITIONS_RAW_DIR", "OPENCONDITIONS_ARCHIVE_DIR"]) {
        const target = await blank();
        const path = join(await mkdtemp(join(directory, "odd-")), "below", "volume");
        if (!what.includes("leads through")) await mkdir(join(path, ".."));
        await put(path);
        target.ctx.env[variable] = path;
        await expect(target.restore(file), `${what}, ${variable}`).rejects.toThrow(
          /cannot be looked into|still hold files of before the loss/,
        );
        const [schema] = await target.sql`SELECT to_regnamespace('conditions') AS name`;
        expect(schema, what).toEqual({ name: null });
        if (what.includes("somebody")) await chmod(path, 0o700);
      }
    }
    // What a filesystem puts there by itself is no leftover.
    const fresh = await blank();
    await mkdir(join(fresh.ctx.env["OPENCONDITIONS_RAW_DIR"] as string, "lost+found"), {
      recursive: true,
    });
    await fresh.restore(file);
  }, 120_000);

  it("refuses to resume on a different revision than the one it read", async () => {
    await setUp();
    const { ctx, sql, restore } = await blank();
    await restore(await exported());
    // Another administrator commits after the resume operation takes its snapshot.
    let changed = false;
    const concurrent = new Proxy(sql, {
      get(target, key) {
        if (key !== "begin") return Reflect.get(target, key);
        return async (...args: unknown[]) => {
          const value = await Reflect.apply(target.begin, target, args);
          if (!changed && typeof args[0] === "string" && args[0].includes("READ ONLY")) {
            changed = true;
            await sql`UPDATE conditions.instance_state SET revision = revision + 1`;
          }
          return value;
        };
      },
    });
    const operations = new InstanceOperations({ ...ctx, sql: concurrent });
    await expect(operations.resume({ ...WHO, ...CONFIRMED })).rejects.toThrow(/changed/);
    expect(changed).toBe(true);
    expect((await readBasis(ctx)).recovery?.resumedAt).toBeNull();
    expect(await sql`SELECT 1 FROM conditions.dispatch_reservation`).toHaveLength(0);
    expect((await operations.resume({ ...WHO, ...CONFIRMED })).outcome).toBe("committed");
  });

  it("judges the release anew: a pinned one has to be at hand, and a withdrawn one stays out", async () => {
    await setUp();
    const next = testRelease(4, { files: keyedFiles() });
    const bundle = await t.publisher.publish(next);
    const { release } = await t.operations.import(bundle, WHO);
    await t.apply({ release: { digest: release!.digest, pinned: true } });
    const file = await exported();
    const bare = await blank();
    await expect(bare.restore(file)).rejects.toThrow(
      /pinned to release 4 .* which this image does not carry/,
    );
    expect(await bare.restore(file, { bundle })).toMatchObject({ installed: { sequence: 4 } });

    // The export remembers a withdrawal, and an older bundle does not undo it.
    await t.sql`
      INSERT INTO conditions.importer_withdrawal (digest, reason, withdrawn_at)
      VALUES (${release!.digest}, 'it was broken', now())`;
    const later = await blank();
    const refused = await later.restore(await exported(), { bundle });
    expect(refused.installed).toBeUndefined();
    expect(refused.notInstalled).toMatch(/its publisher withdrew: it was broken/);
    // A restart cannot turn the new image into the missing pin.
    await settleInstance(later.ctx);
    await settleInstance(later.ctx);
    expect((await later.operations.status()).unreadable).toContain(release!.digest);
    expect((await readBasis(later.ctx)).configuration).toMatchObject({
      release: null,
      pinned: true,
    });
    await expect(later.operations.exportSetup(RECOVERY)).rejects.toThrow(/pinned release/);
    await expect(later.operations.resume({ ...WHO, ...CONFIRMED })).rejects.toThrow(
      /it has no release to go on with/,
    );
  }, 60_000);

  it("can go without what was sealed by a lost key, and asks for all of it again", async () => {
    await setUp();
    const { operations, ctx, sql, restore } = await blank({ secretsKey: OTHER_KEY });
    await restore(await exported(), { withoutSealed: true });
    const standing = (await operations.accounts()).find(({ account }) => account === ACCOUNT)!;
    expect(standing).toMatchObject({ authority: "none", version: 1 });
    expect((await sql`SELECT 1 FROM conditions.federation_instance_key`).length).toBe(0);
    await operations.setCredentials({ ...WHO, account: ACCOUNT, values: SECRETS, access: "same" });
    const feed = (await readBasis(ctx)).installed!.catalog.feeds.find(
      ({ id }) => id === KEYED_FEED,
    )!;
    expect(await credentialSource(sql, ctx).of(feed)).toMatchObject({
      [`${ACCOUNT}.password`]: SECRETS.password,
    });
  }, 60_000);

  it("keeps an account of the deployment revoked that no longer knows its revoked values", async () => {
    await t.sql`
      INSERT INTO conditions.provider_credential (account, revoked_at, revoked_digest)
      VALUES ('us-oh-ohgo', now(), ${"0".repeat(64)})`;
    const { sql, restore } = await blank({ secretsKey: OTHER_KEY });
    await restore(await exported(), { withoutSealed: true });
    expect(
      await sql`SELECT revoked_at IS NOT NULL AS revoked, revoked_digest AS digest
                  FROM conditions.provider_credential WHERE account = 'us-oh-ohgo'`,
    ).toMatchObject([{ revoked: true, digest: null }]);
  }, 60_000);

  it("carries sealed credentials to the same key, and opens them for the same instance alone", async () => {
    await setUp();
    const { ctx, sql, restore } = await blank({ secretsKey: SecretsKey.parse(TEST_SECRETS_KEY) });
    await restore(await exported());
    const feed = (await readBasis(ctx)).installed!.catalog.feeds.find(
      ({ id }) => id === KEYED_FEED,
    )!;
    expect(await credentialSource(sql, ctx).of(feed)).toMatchObject({
      [`${ACCOUNT}.password`]: SECRETS.password,
    });
    await expect(
      credentialSource(sql, { ...ctx, instanceId: "other.example.org" }).of(feed),
    ).rejects.toMatchObject({ gap: { reason: "unreadable" } });
  }, 60_000);
});
