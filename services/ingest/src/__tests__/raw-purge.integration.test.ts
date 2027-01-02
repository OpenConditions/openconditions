import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordErasure } from "@openconditions/core/server";
import { digestPayload, readRawPayload } from "@openconditions/ingest-framework";
import { eraseRecord, liftRecord, requestRawPurges } from "@openconditions/storage";
import {
  createTestDatabase,
  setPermissions,
  type TestDatabase,
} from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { readCheckpoint } from "../pipeline/checkpoint.js";
import { createRawArchive } from "../raw/archive.js";
import { keepingRaw } from "../raw/keeping.js";
import { confirmVolumeDestroyed, pendingPurges, purgeForbiddenRaw } from "../raw/purge.js";
import { openAttempt } from "./helpers/authority.js";
import { seedFlowSource } from "./helpers/flow-series.js";
import { registry } from "./helpers/situations.js";

const SOURCE = "xx-purged-feed";
const ERASED = { class: "situation" as const, id: `oc:situation:${SOURCE}:1` };
const at = new Date("2026-12-31T10:00:00Z");

let db: TestDatabase;
let sql: postgres.Sql;
let primary: string;
let heavy: string;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 5 } });
  sql = db.sql;
  await seedFlowSource(sql, SOURCE, "roads");
  // A heavy process ran once and stopped long ago.
  await sql`INSERT INTO conditions.ingest_role_lease
    (role, incarnation, holder, compatibility, acquired_at, expires_at)
    VALUES ('heavy', 1, 'h', 'c', now() - interval '9 days', now() - interval '8 days')`;
}, 60_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.raw_payload, conditions.raw_purge, conditions.federation_tombstone,
    conditions.source_poll_attempt, conditions.importer_checkpoint, conditions.checkpoint_purge,
    conditions.jma_download, conditions.bulletin_message`;
  await setPermissions(sql, SOURCE, { retain: "yes" });
  await sql`INSERT INTO conditions.source_poll_attempt
    (source, attempted_at, outcome, network_validated) VALUES (${SOURCE}, now(), 'changed', true)`;
  const root = await mkdtemp(join(tmpdir(), "oc-raw-purge-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  primary = join(root, "primary");
  heavy = join(root, "heavy");
  for (const dir of [primary, heavy]) await mkdir(dir);
});

const deny = () => setPermissions(sql, SOURCE, { retain: "no" });
const purge = (dir: string, role: "primary" | "heavy") =>
  purgeForbiddenRaw(sql, { dir, role, now: at });
const url = "https://publisher.example/feed";
const meta = { sourceId: SOURCE, fetchId: 1, fetchedAt: at, tier: "situation" as const, url };
const capture = (dir: string, text: string) => {
  const body = Buffer.from(text);
  return createRawArchive(sql, { dir }).capture(meta, body, digestPayload(url, body));
};
/** Every file below a volume, whatever directories are left. */
const files = async (dir: string) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
const pendingRoles = (pending: readonly { role: string }[]) => pending.map((p) => p.role);

describe("a purge of raw files", () => {
  const erase = () =>
    eraseRecord(sql, ERASED, { registry, instanceId: "test.local", now: at.toISOString() });

  it("retains each volume's debt through a lift before the first pass, without losing a fresh capture", async () => {
    await capture(primary, "old");
    await capture(heavy, "elsewhere");
    await mkdir(join(heavy, "acquisition"));
    await writeFile(join(heavy, "acquisition", `${SOURCE}.cache`), "old cache");
    await erase();
    await liftRecord(sql, ERASED.id);
    // Neither poll time nor payload identity is a generation: these all have the same timestamp.
    await capture(primary, "new");
    await capture(primary, "elsewhere");
    expect(pendingRoles(await pendingPurges(sql)).sort()).toEqual(["heavy", "primary"]);
    expect(pendingRoles((await purge(primary, "primary")).pending)).toEqual(["heavy"]);
    expect(await files(primary)).toHaveLength(2);
    expect((await purge(heavy, "heavy")).pending).toEqual([]);
    expect(await files(heavy)).toEqual([]);
    const current = await sql<{ storage_key: string }[]>`
      SELECT storage_key FROM conditions.raw_payload WHERE evicted_at IS NULL`;
    const bodies = await Promise.all(
      current.map((row) => readRawPayload(primary, row.storage_key)),
    );
    expect(bodies.map((body) => body.toString()).sort()).toEqual(["elsewhere", "new"]);
  });

  it("cannot acknowledge a second erasure with a pass that started before the first lift", async () => {
    await capture(primary, "old");
    await erase();
    let underway!: ReturnType<typeof purge>;
    await sql.begin(async (held) => {
      await held`SELECT 1 FROM conditions.raw_payload WHERE source_id = ${SOURCE} FOR UPDATE`;
      underway = purge(primary, "primary");
      // The worker has read its generation and is waiting to lock the index entry.
      await expect
        .poll(async () => (await sql`SELECT 1 FROM pg_locks WHERE NOT granted`).length)
        .toBe(1);
      await liftRecord(sql, ERASED.id);
      await erase();
      await liftRecord(sql, ERASED.id);
    });
    expect(pendingRoles((await underway).pending).sort()).toEqual(["heavy", "primary"]);
    await capture(primary, "new");
    expect(pendingRoles((await purge(primary, "primary")).pending)).toEqual(["heavy"]);
    expect(await files(primary)).toHaveLength(1);
  });

  it("does not acknowledge an absent volume with only unindexed files or evict a new copy on confirmation", async () => {
    await mkdir(join(heavy, SOURCE));
    await writeFile(join(heavy, SOURCE, "orphan.zst"), "orphan");
    await erase();
    await liftRecord(sql, ERASED.id);
    await purge(primary, "primary");
    expect(pendingRoles((await purge(join(heavy, "absent"), "heavy")).pending)).toEqual(["heavy"]);
    await capture(primary, "new");
    expect(await confirmVolumeDestroyed(sql, "heavy", at)).toEqual([SOURCE]);
    expect(await sql`SELECT 1 FROM conditions.raw_payload WHERE evicted_at IS NULL`).toHaveLength(
      1,
    );
  });

  it("rejects a stream from before a lift and rechecks the volume when an old poll ends", async () => {
    const archive = createRawArchive(sql, { dir: primary });
    const body = Buffer.from("before");
    const writer = (await archive.writer(meta))!;
    await writer.write(body);
    await sql`UPDATE conditions.source_poll_attempt SET outcome = 'running'`;
    await erase();
    await liftRecord(sql, ERASED.id);
    await archive.finish(meta, writer, digestPayload(url, body));
    expect(await sql`SELECT 1 FROM conditions.raw_payload WHERE evicted_at IS NULL`).toHaveLength(
      0,
    );
    expect(pendingRoles((await purge(primary, "primary")).pending).sort()).toEqual([
      "heavy",
      "primary",
    ]);
    await sql`UPDATE conditions.source_poll_attempt SET outcome = 'failed'`;
    await capture(primary, "after");
    expect(pendingRoles((await purge(primary, "primary")).pending)).toEqual(["heavy"]);
    expect(await files(primary)).toHaveLength(1);
  });

  it.each(["before", "during"])(
    "prevents a poll admitted %s erasure from opening a file after lift",
    async (when) => {
      if (when === "during") await erase();
      const permit = await openAttempt(sql, SOURCE, at.toISOString());
      if (when === "before") await erase();
      await liftRecord(sql, ERASED.id);
      const archive = createRawArchive(sql, { dir: primary });
      const old = await archive.writer({ ...meta, fetchId: permit.attemptId, permit });
      await old?.abort();
      expect(old).toBeUndefined();
      const next = await openAttempt(sql, SOURCE, at.toISOString());
      const body = Buffer.from("after");
      await archive.capture(
        { ...meta, fetchId: next.attemptId, permit: next },
        body,
        digestPayload(url, body),
      );
      await sql`UPDATE conditions.source_poll_attempt SET outcome = 'failed' WHERE id = ${permit.attemptId}`;
      expect(pendingRoles((await purge(primary, "primary")).pending)).toEqual(["heavy"]);
      expect(await files(primary)).toHaveLength(1);
    },
  );

  it("queues a restored erasure even if it is lifted before the worker starts", async () => {
    await capture(primary, "before");
    await recordErasure(sql, ERASED.id, at.toISOString());
    await liftRecord(sql, ERASED.id);
    await purge(primary, "primary");
    expect(await files(primary)).toEqual([]);
  });

  it("clears retained working documents again on a second erasure but not on ordinary retries", async () => {
    const retain = () => sql`INSERT INTO conditions.jma_download (url, source_id, value)
      VALUES ('u', ${SOURCE}, '{"data":"working"}')`;
    await retain();
    await erase();
    expect(await sql`SELECT 1 FROM conditions.jma_download`).toHaveLength(0);
    await retain();
    await purge(primary, "primary");
    expect(await sql`SELECT 1 FROM conditions.jma_download`).toHaveLength(1);
    await eraseRecord(
      sql,
      { class: "situation", id: `oc:situation:${SOURCE}:2` },
      { registry, instanceId: "test.local", now: at.toISOString() },
    );
    expect(await sql`SELECT 1 FROM conditions.jma_download`).toHaveLength(0);
  });

  it("retries a locked checkpoint after a lift and leaves a replacement revision intact", async () => {
    await sql`INSERT INTO conditions.importer_checkpoint
      (source_id, scope, slot, version, revision, as_of, coverage, importer, data, documents)
      SELECT ${SOURCE}, scope, 'hazards/jma-xml', 1, 7, now(), '{}', 'reader', convert_to('{"doc":"old","ended":true}', 'UTF8'), 'doc'
        FROM unnest(ARRAY['locked', 'replaced']) AS scope`;
    await sql.begin(async (held) => {
      await held`SELECT 1 FROM conditions.importer_checkpoint FOR UPDATE`;
      await erase();
      await sql.begin((tx) => requestRawPurges(tx));
      await liftRecord(sql, ERASED.id);
      await purge(primary, "primary");
      expect((await purge(heavy, "heavy")).pending).toEqual([]);
      expect(await sql`SELECT 1 FROM conditions.checkpoint_purge`).toHaveLength(2);
      await expect(readCheckpoint(sql, SOURCE, "locked")).rejects.toThrow("waiting for removal");
      await held`UPDATE conditions.importer_checkpoint
        SET revision = 8, data = convert_to('{"doc":"new"}', 'UTF8') WHERE scope = 'replaced'`;
    });
    await purge(primary, "primary");
    await purge(heavy, "heavy");
    expect(await sql`SELECT 1 FROM conditions.checkpoint_purge`).toHaveLength(0);
    expect(
      await sql`SELECT scope, revision::int, convert_from(data, 'UTF8') AS payload
      FROM conditions.importer_checkpoint ORDER BY scope`,
    ).toEqual([
      { scope: "locked", revision: 8, payload: '{"doc":"","ended":true}' },
      { scope: "replaced", revision: 8, payload: '{"doc":"new"}' },
    ]);
  });

  it("preserves a cache saved after the lift when only the raw archive stays off", async () => {
    await sql`UPDATE conditions.source SET raw_retention = 'unarchived' WHERE id = ${SOURCE}`;
    onTestFinished(async () => {
      await sql`UPDATE conditions.source SET raw_retention = DEFAULT WHERE id = ${SOURCE}`;
    });
    const dir = join(primary, "acquisition");
    await mkdir(dir);
    await writeFile(join(dir, `${SOURCE}.cache`), "before");
    await erase();
    await liftRecord(sql, ERASED.id);
    await keepingRaw(sql, SOURCE, ({ cacheGeneration }) =>
      writeFile(join(dir, `${SOURCE}.cache.${cacheGeneration}`), "after"),
    );
    await purge(primary, "primary");
    expect(await readdir(dir)).toHaveLength(1);
    expect((await readdir(dir))[0]).not.toBe(`${SOURCE}.cache`);
  });

  it("reopens every volume for erasure even if its raw archive was already cleared", async () => {
    await sql`UPDATE conditions.source SET raw_retention = 'unarchived' WHERE id = ${SOURCE}`;
    onTestFinished(async () => {
      await sql`UPDATE conditions.source SET raw_retention = DEFAULT WHERE id = ${SOURCE}`;
    });
    await mkdir(join(heavy, "acquisition"));
    const cache = join(heavy, "acquisition", `${SOURCE}.cache`);
    await writeFile(cache, "accepted working data");
    await purge(primary, "primary");
    expect((await purge(heavy, "heavy")).pending).toEqual([]);
    expect(existsSync(cache)).toBe(true);

    await eraseRecord(sql, ERASED, { registry, instanceId: "test.local", now: at.toISOString() });
    expect(pendingRoles((await purge(primary, "primary")).pending)).toEqual(["heavy"]);
    expect((await purge(heavy, "heavy")).pending).toEqual([]);
    expect(existsSync(cache)).toBe(false);
  });

  it("covers a stopped volume and staged files that no index names", async () => {
    await mkdir(join(primary, "acquisition"));
    await writeFile(join(primary, "acquisition", `${SOURCE}.cache.4711.tmp`), "half a cache");
    await mkdir(join(heavy, SOURCE));
    await writeFile(join(heavy, SOURCE, "orphan.zst"), "not indexed");
    await deny();

    const first = await purge(primary, "primary");
    expect(await files(primary)).toEqual([]);
    // Nothing says the stopped volume holds none of it: it is asked for and shown until it was looked at.
    expect(pendingRoles(first.pending)).toEqual(["heavy"]);
    const second = await purge(heavy, "heavy");
    expect(await files(heavy)).toEqual([]);
    expect(second.pending).toEqual([]);
  });

  it("takes the staged file from under a write that began before it", async () => {
    const archive = createRawArchive(sql, { dir: primary });
    const body = Buffer.from("streamed");
    const writer = await archive.writer(meta);
    await writer!.write(body);
    await deny();
    expect(pendingRoles((await purge(primary, "primary")).pending)).toEqual(["heavy"]);
    await archive.finish(meta, writer!, digestPayload(url, body));
    expect(await files(primary)).toEqual([]);
    expect(await sql`SELECT 1 FROM conditions.raw_payload`).toHaveLength(0);
  });

  it("waits for a write that is just beginning, and none begins after it", async () => {
    let begun!: () => void;
    let finish!: () => void;
    const beginning = new Promise<void>((resolve) => (begun = resolve));
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const file = join(primary, SOURCE, "late.zst");
    const write = keepingRaw(sql, SOURCE, async () => {
      begun();
      await finished;
      await mkdir(join(primary, SOURCE));
      await writeFile(file, "late");
    });
    await beginning;
    await deny();
    let purged = false;
    const purging = purge(primary, "primary").then((result) => {
      purged = true;
      return result;
    });
    await expect
      .poll(async () => (await sql`SELECT 1 FROM pg_locks WHERE NOT granted`).length)
      .toBe(1);
    expect(purged).toBe(false);
    finish();
    await write;
    expect(pendingRoles((await purging).pending)).toEqual(["heavy"]);
    expect(existsSync(file)).toBe(false);
    await capture(primary, "after");
    expect(await keepingRaw(sql, SOURCE, async () => "kept")).toBeUndefined();
    expect(await files(primary)).toEqual([]);
  });

  it("does not take a volume that is not there for a clean one", async () => {
    await capture(primary, "indexed");
    await deny();
    const gone = await purge(join(primary, "not-mounted"), "primary");
    expect(pendingRoles(gone.pending).sort()).toEqual(["heavy", "primary"]);
    expect(await files(primary)).toHaveLength(1);
  });

  it("goes for the source of an erased record while the erasure stands", async () => {
    const ctx = { registry, instanceId: "test.local", now: at.toISOString() };
    await capture(primary, "says what was erased");
    await eraseRecord(sql, ERASED, ctx);
    expect((await purge(primary, "primary")).removed).toEqual(new Map([[SOURCE, 1]]));
    await capture(primary, "says it again");
    expect(await files(primary)).toEqual([]);

    await liftRecord(sql, ERASED.id);
    await capture(primary, "after the erasure was lifted");
    expect(await files(primary)).toHaveLength(1);
    // Erased anew before any purge ran in between: what was settled is open again.
    await eraseRecord(sql, ERASED, ctx);
    const again = await purge(primary, "primary");
    expect(await files(primary)).toEqual([]);
    expect(pendingRoles(again.pending)).toEqual(["heavy"]);
  });
});
