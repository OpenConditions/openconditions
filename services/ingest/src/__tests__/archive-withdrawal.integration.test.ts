import { createHash } from "node:crypto";
import { link, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRecordArchive } from "@openconditions/publishers";
import { eraseRecord, liftRecord } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildDailyArchive, pruneWithdrawnArchives } from "../pipeline/archive-build.js";
import { registry, situationDraft, writeSituations } from "./helpers/situations.js";

/** The process ends at the change of a file this counts down to: that one and all later ones fail. */
const disk = vi.hoisted(() => ({
  changesLeft: Number.POSITIVE_INFINITY,
  changes: 0,
  /** Sees each file as it is about to take a name. */
  naming: async (_file: string, _name: string): Promise<void> => {},
}));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const ending =
    <A extends unknown[], R>(change: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      disk.changes++;
      if (disk.changesLeft-- <= 0) throw new Error("the process is gone");
      return change(...args);
    };
  const rename = async (file: string, name: string) => {
    await disk.naming(file, name);
    return real.rename(file, name);
  };
  return { ...real, rename: ending(rename), link: ending(real.link), rm: ending(real.rm) };
});

const SOURCE = "de-autobahn-events";
const ERASED = `oc:situation:${SOURCE}:erased`;
const KEPT = `oc:situation:${SOURCE}:kept`;
const erasing = { registry, instanceId: "test.local", now: "2026-09-08T12:00:00Z" };

let db: TestDatabase;
let sql: postgres.Sql;
let dir: string;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 5 } });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.archive_withdrawal, conditions.archive_erasure, conditions.archive_file,
    conditions.federation_tombstone, conditions.instance_state CASCADE`;
  dir = await mkdtemp(join(tmpdir(), "oc-archive-withdrawal-"));
  onTestFinished(() => {
    disk.changesLeft = Number.POSITIVE_INFINITY;
    return rm(dir, { recursive: true, force: true });
  });
  const words = (text: string) => ({ headline: [{ lang: "de", text }] });
  await writeSituations(sql, SOURCE, [
    situationDraft("erased", words("erased")),
    situationDraft("kept", { ...words("kept"), relations: [refersTo(ERASED)] }),
  ]);
});

const refersTo = (id: string) => ({ ref: { class: "situation", id }, relation: "related" });
const night = (day: string) =>
  buildDailyArchive(sql, { outputDir: dir, now: () => new Date(`${day}T03:30:00Z`) });
const erase = () => eraseRecord(sql, { class: "situation", id: ERASED }, erasing);

/** The records in every file of situations there is, by its name. */
async function situations(): Promise<Record<string, string[]>> {
  const names = (await readdir(dir)).filter((name) => name.startsWith("archive-situation"));
  const ids: Record<string, string[]> = {};
  for (const name of names.sort()) {
    ids[name] = [];
    for await (const page of readRecordArchive(join(dir, name))) {
      ids[name].push(...page.map((record) => record["id"] as string));
      expect(JSON.stringify(page), name).not.toContain("erased");
    }
  }
  return ids;
}

/** Every name, its contents and the listing agree on an archive without the erased record. */
async function expectFreed(): Promise<void> {
  expect(await situations()).toEqual({
    "archive-situation-2026-09-07.parquet": [KEPT],
    "archive-situation-2026-09-08.parquet": [KEPT],
    "archive-situation.parquet": [KEPT],
  });
  const inode = async (name: string) => (await stat(join(dir, name))).ino;
  expect(await inode("archive-situation.parquet")).toBe(
    await inode("archive-situation-2026-09-08.parquet"),
  );
  expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  const listed = await sql<{ file_name: string; sha256: string; bytes: number }[]>`
    SELECT file_name, sha256, bytes::int AS bytes FROM conditions.archive_file`;
  expect(listed).toHaveLength(4);
  for (const { file_name, sha256, bytes } of listed) {
    const file = await readFile(join(dir, file_name));
    expect({ sha256, bytes }, file_name).toEqual({
      sha256: createHash("sha256").update(file).digest("hex"),
      bytes: file.length,
    });
  }
  // Two nights and the latest of each class.
  expect(await sql`SELECT 1 FROM conditions.archive_erasure`).toHaveLength(12);
}

describe("an erasure and the archive files kept from earlier nights", () => {
  it("removes old generations after lift, including restored dated hard links, while retaining a later poll", async () => {
    await night("2026-09-07");
    const dated = join(dir, "archive-situation-2026-09-07.parquet");
    const saved = join(dir, "backup");
    await link(dated, saved);
    await erase();
    await liftRecord(sql, ERASED);
    await pruneWithdrawnArchives(sql, dir);
    expect(await situations()).toEqual({
      "archive-situation-2026-09-07.parquet": [KEPT],
      "archive-situation.parquet": [KEPT],
    });
    await writeSituations(sql, SOURCE, [situationDraft("erased")], "2026-09-09T01:00:00Z");
    await night("2026-09-09");
    await rm(dated);
    await link(saved, dated);
    const alias = join(dir, "archive-situation-2026-09-08.parquet");
    await link(saved, alias);
    await pruneWithdrawnArchives(sql, dir);
    const ids = async (path: string) => {
      const ids: string[] = [];
      for await (const page of readRecordArchive(path)) {
        ids.push(...page.map((record) => record["id"] as string));
      }
      return ids;
    };
    expect(await ids(dated)).toEqual([KEPT]);
    expect(await ids(alias)).toEqual([KEPT]);
    expect(await ids(join(dir, "archive-situation.parquet"))).toEqual([ERASED]);
    expect(
      await sql`SELECT file_name FROM conditions.archive_file WHERE record_class = 'situation'`,
    ).toEqual([{ file_name: "archive-situation-2026-09-09.parquet" }]);
  });

  it("rechecks a restored archive from another history at the same sequence number", async () => {
    // Two recoveries of the same database record different decisions in the same position.
    await sql`TRUNCATE conditions.archive_withdrawal RESTART IDENTITY`;
    const other = `oc:situation:${SOURCE}:other`;
    await eraseRecord(sql, { class: "situation", id: other }, erasing);
    await liftRecord(sql, other);
    await night("2026-09-07");
    await sql`TRUNCATE conditions.archive_withdrawal RESTART IDENTITY`;
    await erase();
    await liftRecord(sql, ERASED);
    await pruneWithdrawnArchives(sql, dir);
    expect(await situations()).toEqual({
      "archive-situation-2026-09-07.parquet": [KEPT],
      "archive-situation.parquet": [KEPT],
    });
  });

  it("withholds an interrupted rewrite even if the lift commits during the pass", async () => {
    await night("2026-09-07");
    await night("2026-09-08");
    await erase();
    let lifted = false;
    disk.naming = async () => {
      if (!lifted) lifted = await liftRecord(sql, ERASED);
    };
    onTestFinished(() => {
      disk.naming = async () => {};
    });
    disk.changesLeft = 1;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await pruneWithdrawnArchives(sql, dir).catch(() => {});
    errors.mockRestore();
    disk.changesLeft = Number.POSITIVE_INFINITY;
    expect(lifted).toBe(true);
    expect(await sql`SELECT 1 FROM conditions.archive_file`).toHaveLength(0);
    await pruneWithdrawnArchives(sql, dir);
    await expectFreed();
  });

  it("withdraws the listing with the erasure itself", async () => {
    await night("2026-09-07");
    expect(await sql`SELECT 1 FROM conditions.archive_file`).toHaveLength(4);
    await erase();
    expect(await sql`SELECT 1 FROM conditions.archive_file`).toHaveLength(0);
  });

  it("is repaired by the next run wherever one was cut short, and not acknowledged before", async () => {
    const cutShort = async (after: number) => {
      disk.changesLeft = Number.POSITIVE_INFINITY;
      await sql`TRUNCATE conditions.archive_withdrawal, conditions.archive_erasure, conditions.federation_tombstone, conditions.situation CASCADE`;
      await rm(dir, { recursive: true, force: true });
      const words = (text: string) => ({ headline: [{ lang: "de", text }] });
      await writeSituations(sql, SOURCE, [
        situationDraft("erased", words("erased")),
        situationDraft("kept", { ...words("kept"), relations: [refersTo(ERASED)] }),
      ]);
      await night("2026-09-07");
      await night("2026-09-08");
      await erase();
      disk.changes = 0;
      disk.changesLeft = after;
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      await pruneWithdrawnArchives(sql, dir).catch(() => {});
      errors.mockRestore();
      const ended = disk.changes > after;
      disk.changesLeft = Number.POSITIVE_INFINITY;
      if (ended) expect(await sql`SELECT 1 FROM conditions.archive_erasure`).toHaveLength(0);
      await pruneWithdrawnArchives(sql, dir);
      await expectFreed();
      return ended;
    };
    let changes = 0;
    while (await cutShort(changes)) changes++;
    // Two nights' files and the stable name of one of them, which takes a link and a rename.
    expect(changes).toBe(4);
  }, 120_000);

  it("looks again into a file put back from a backup, and into no other", async () => {
    await night("2026-09-07");
    const name = join(dir, "archive-situation-2026-09-07.parquet");
    const older = await readFile(name);
    await erase();
    await night("2026-09-08");
    await expectFreed();
    const before = disk.changes;
    await pruneWithdrawnArchives(sql, dir);
    expect(disk.changes).toBe(before);

    await writeFile(name, older);
    expect(await pruneWithdrawnArchives(sql, dir)).toBe(2);
    expect(disk.changes).toBe(before + 1);
    await expectFreed();
  });

  it("keeps an archive that was being built from being installed with the record", async () => {
    await night("2026-09-07");
    let erased = false;
    // The erasure commits after the build read its records and before its files take their names.
    const racing = new Proxy(sql, {
      get(target, key, receiver) {
        if (key !== "begin") return Reflect.get(target, key, receiver) as unknown;
        return async (...args: unknown[]) => {
          if (args.length === 1 && !erased) {
            erased = true;
            await erase();
          }
          return (target.begin as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
    const installed: string[] = [];
    disk.naming = async (file, name) => {
      if (!erased || !name.includes("archive-situation")) return;
      for await (const page of readRecordArchive(file)) {
        installed.push(...page.map((record) => record["id"] as string));
      }
    };
    onTestFinished(() => {
      disk.naming = async () => {};
    });
    const now = () => new Date("2026-09-08T03:30:00Z");
    expect(await buildDailyArchive(racing, { outputDir: dir, now })).not.toBeNull();
    expect(new Set(installed)).toEqual(new Set([KEPT]));
    expect(erased).toBe(true);
    await expectFreed();
  }, 60_000);
});
