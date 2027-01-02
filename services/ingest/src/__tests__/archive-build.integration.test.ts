import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordErasure, scanRecords } from "@openconditions/core/server";
import { switchAuthority } from "@openconditions/federation";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  archiveKeepNights,
  buildDailyArchive,
  pruneWithdrawnArchives,
} from "../pipeline/archive-build.js";
import { writeSiteReadings } from "./helpers/flow-series.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";
import { succeededAt } from "./helpers/source-status.js";

async function archiveDirectory() {
  const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.archive_erasure, conditions.source_authority,
    conditions.federation_tombstone CASCADE`;
});

type Rec = Record<string, unknown>;

async function bufferOf(file: string): Promise<ArrayBuffer> {
  const buf = await readFile(file);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

async function sha256Of(file: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

async function notedFiles() {
  return sql<
    { record_class: string; file_name: string; sha256: string; bytes: number; built_at: Date }[]
  >`SELECT record_class, file_name, sha256, bytes::int AS bytes, built_at
      FROM conditions.archive_file ORDER BY record_class`;
}

async function readIds(file: string): Promise<string[]> {
  const rows = (await parquetReadObjects({ file: await bufferOf(file) })) as { id: string }[];
  return rows.map((r) => r.id);
}

const shareAlike = {
  origin: "feed",
  sourceId: "de-autobahn-events",
  sourceFormat: "autobahn",
  accessMode: "bulk",
  recordId: "sa",
  attribution: { provider: "OpenStreetMap", license: "ODbL-1.0" },
  privacy: { class: "authoritative" },
};

describe("nightly static archive", () => {
  it("discards its temporary files if it loses the reservation while writing", async () => {
    const outputDir = await archiveDirectory();
    await writeSituations(sql, "de-autobahn-events", [situationDraft("open")]);
    const progress = vi.fn(async (bytes: number) => {
      if (bytes > 0) throw new Error("storage full");
    });
    expect(await buildDailyArchive(sql, { outputDir, progress })).toBeNull();
    expect(progress).toHaveBeenCalled();
    expect((await readdir(outputDir)).filter((file) => file.includes("parquet"))).toEqual([]);
  });
  it("writes one GeoParquet file per record class of the published view, and names each latest", async () => {
    await writeSituations(sql, "de-autobahn-events", [
      situationDraft("open"),
      situationDraft("sa", { provenance: shareAlike }),
    ]);
    await writeSituations(sql, "de-gone", [situationDraft("gone", {}, "de-gone")]);
    await writeSituations(sql, "de-gone", [], "2026-09-06T11:00:00.000Z");

    const dir = await archiveDirectory();
    const result = await buildDailyArchive(sql, {
      now: () => new Date("2026-09-07T03:30:00Z"),
      outputDir: dir,
    });
    expect(result).not.toBeNull();
    for (const cls of ["situation", "feature", "offer", "observation"] as const) {
      expect(result![cls].path).toBe(path.join(dir, `archive-${cls}-2026-09-07.parquet`));
      const latest = path.join(dir, `archive-${cls}.parquet`);
      expect((await stat(latest)).ino).toBe((await stat(result![cls].path)).ino);
    }
    // Share-alike and withdrawn records stay out of a public mirror.
    expect(await readIds(result!.situation.path)).toEqual(["oc:situation:de-autobahn-events:open"]);
    expect(await readIds(result!.feature.path)).toEqual([]);
    // The files a peer fetches, as the signed page will state them.
    expect(await notedFiles()).toEqual(
      await Promise.all(
        (["feature", "observation", "offer", "situation"] as const).map(async (cls) => ({
          record_class: cls,
          file_name: `archive-${cls}-2026-09-07.parquet`,
          sha256: await sha256Of(result![cls].path),
          bytes: result![cls].bytes,
          built_at: new Date("2026-09-07T03:30:00Z"),
        })),
      ),
    );
  }, 60_000);

  it("the daily archive leaves restricted sources out", async () => {
    const source = (id: string, restricted: boolean) => ({
      id,
      domain: "roads",
      format: "autobahn",
      product: "events",
      tier: "authoritative",
      country: "DE",
      operator: id,
      license: "DL-DE-BY-2.0",
      attribution: id,
      restricted,
      cadenceSec: 60,
      freshnessWindowSec: 600,
    });
    await syncSources(sql, [
      source("de-autobahn-events", false),
      source("de-restricted-events", true),
    ]);
    await writeSituations(sql, "de-autobahn-events", [situationDraft("open")]);
    await writeSituations(sql, "de-restricted-events", [
      situationDraft("kept-home", {}, "de-restricted-events"),
    ]);
    const dir = await archiveDirectory();
    const result = await buildDailyArchive(sql, {
      now: () => new Date("2026-09-07T03:30:00Z"),
      outputDir: dir,
    });
    expect(await readIds(result!.situation.path)).toEqual(["oc:situation:de-autobahn-events:open"]);
  }, 60_000);

  it("archives a change-only reading only while its source still polls", async () => {
    await sql`TRUNCATE conditions.observation_latest, conditions.observation,
      conditions.source, conditions.source_status, conditions.source_endpoint CASCADE`;
    const point = { type: "Point" as const, coordinates: [4.9, 52.37] };
    // Stated a day back and never changed since: only its source's polling dates it.
    const at = "2026-09-06T03:00:00.000Z";
    await writeSiteReadings(
      sql,
      "nl-polled",
      [{ site: "s1", geometry: point, at, los: "heavy" }],
      at,
    );
    await writeSiteReadings(
      sql,
      "nl-stopped",
      [{ site: "s1", geometry: point, at, los: "heavy" }],
      at,
    );
    for (const [source, lastSuccess] of [
      ["nl-polled", "2026-09-07T03:28:00.000Z"],
      ["nl-stopped", "2026-09-07T01:00:00.000Z"],
    ] as const) {
      await succeededAt(sql, source, lastSuccess, { freshnessWindowSec: 300 });
    }
    const dir = await archiveDirectory();
    const result = await buildDailyArchive(sql, {
      now: () => new Date("2026-09-07T03:30:00Z"),
      outputDir: dir,
    });
    const rows = (await parquetReadObjects({
      file: await bufferOf(result!.observation.path),
    })) as { id: string; validUntil?: string }[];
    expect(rows.map((r) => r.id)).toEqual([expect.stringContaining("oc:observation:nl-polled:")]);
  }, 60_000);

  it("keeps earlier nights but never offers a displaced source as the latest mirror", async () => {
    const sourceId = "de-autobahn-events";
    const dir = await archiveDirectory();
    const latest = path.join(dir, "archive-situation.parquet");
    const build = async (day: number) => {
      const result = await buildDailyArchive(sql, {
        now: () => new Date(Date.UTC(2026, 8, day, 3)),
        outputDir: dir,
      });
      return result!.situation.path;
    };
    const choose = (origin: string | null) =>
      switchAuthority(sql, { sourceId, origin, now: new Date().toISOString(), by: "operator" });
    await writeSituations(sql, sourceId, [situationDraft("local")]);
    const original = await build(7);
    const ids = ["oc:situation:de-autobahn-events:local"];
    expect(await readIds(latest)).toEqual(ids);
    await choose("peer.example");
    expect(await notedFiles()).toEqual([]);
    await pruneWithdrawnArchives(sql, dir);
    expect(await notedFiles()).toEqual([]);
    await expect(stat(latest)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readIds(original)).toEqual(ids);
    expect(await readIds(await build(8))).toEqual([]);
    expect(await readIds(latest)).toEqual([]);
    expect(await notedFiles()).toHaveLength(4);

    await choose(null);
    // An earlier set of files comes back with a volume restore.
    for (const cls of ["situation", "feature", "offer", "observation"]) {
      await rm(path.join(dir, `archive-${cls}-2026-09-08.parquet`));
    }
    await pruneWithdrawnArchives(sql, dir);
    expect(await notedFiles()).toEqual([]);
    await expect(stat(latest)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readIds(await build(9))).toEqual([]);
    expect(await readIds(original)).toEqual(ids);
  }, 60_000);

  it("moves each latest name to the newest build", async () => {
    await writeSituations(sql, "de-autobahn-events", [situationDraft("first")]);
    const dir = await archiveDirectory();
    await buildDailyArchive(sql, { now: () => new Date("2026-09-07T03:30:00Z"), outputDir: dir });
    await writeSituations(
      sql,
      "de-autobahn-events",
      [situationDraft("second")],
      "2026-09-07T10:00:00Z",
    );
    await buildDailyArchive(sql, { now: () => new Date("2026-09-08T03:30:00Z"), outputDir: dir });
    expect(await readIds(path.join(dir, "archive-situation.parquet"))).toEqual([
      "oc:situation:de-autobahn-events:second",
    ]);
    expect(await readIds(path.join(dir, "archive-situation-2026-09-07.parquet"))).toEqual([
      "oc:situation:de-autobahn-events:first",
    ]);
  }, 60_000);

  it("removes an erased record from every earlier night's file", async () => {
    await writeSituations(sql, "de-autobahn-events", [
      situationDraft("kept"),
      situationDraft("erased"),
    ]);
    const dir = await archiveDirectory();
    const erased = "oc:situation:de-autobahn-events:erased";
    await buildDailyArchive(sql, { now: () => new Date("2026-09-07T03:30:00Z"), outputDir: dir });
    const firstNight = path.join(dir, "archive-situation-2026-09-07.parquet");
    expect(await readIds(firstNight)).toEqual([
      "oc:situation:de-autobahn-events:erased",
      "oc:situation:de-autobahn-events:kept",
    ]);
    const before = (await parquetReadObjects({ file: await bufferOf(firstNight) })) as Rec[];

    // Erased and still stored, as a restored backup leaves it: no file holds it all the same.
    await recordErasure(sql, erased, "2026-09-07T09:00:00Z");
    await buildDailyArchive(sql, { now: () => new Date("2026-09-08T03:30:00Z"), outputDir: dir });

    expect(await readIds(firstNight)).toEqual(["oc:situation:de-autobahn-events:kept"]);
    expect(await readIds(path.join(dir, "archive-situation-2026-09-08.parquet"))).toEqual([
      "oc:situation:de-autobahn-events:kept",
    ]);
    // The rows that stay are as they were, geometry and metadata included.
    const after = (await parquetReadObjects({ file: await bufferOf(firstNight) })) as Rec[];
    expect(after).toEqual(before.filter((r) => r["id"] !== erased));
    const meta = parquetMetadata(await bufferOf(firstNight));
    expect(meta.key_value_metadata?.some((kv) => kv.key === "geo")).toBe(true);
  }, 60_000);

  it("moves the latest name along with the rewritten file it points at", async () => {
    await writeSituations(sql, "de-autobahn-events", [
      situationDraft("kept"),
      situationDraft("erased"),
    ]);
    const dir = await archiveDirectory();
    try {
      await buildDailyArchive(sql, { now: () => new Date("2026-09-07T03:30:00Z"), outputDir: dir });
      // A peer's erasure is of what it sent, and nothing of a peer's is in an archive.
      for (const local of ["kept", "erased"]) {
        const id = `oc:situation:de-autobahn-events:${local}`;
        await recordErasure(sql, id, "2026-09-07T09:00:00Z", "peer.example");
      }
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(0);
      await recordErasure(sql, "oc:situation:de-autobahn-events:erased", "2026-09-07T09:00:00Z");
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(1);
      const latest = path.join(dir, "archive-situation.parquet");
      const dated = path.join(dir, "archive-situation-2026-09-07.parquet");
      expect(await readIds(latest)).toEqual(["oc:situation:de-autobahn-events:kept"]);
      expect((await stat(latest)).ino).toBe((await stat(dated)).ino);
      // A peer checks the rewritten file against what it holds now.
      expect((await notedFiles()).find((f) => f.record_class === "situation")).toMatchObject({
        sha256: await sha256Of(dated),
        bytes: (await stat(dated)).size,
      });
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(0);
    } finally {
      await sql`TRUNCATE conditions.federation_tombstone`;
    }
  }, 60_000);

  it("looks into a kept file once for what was erased, and again only when it is another file", async () => {
    await writeSituations(sql, "de-autobahn-events", [
      situationDraft("kept"),
      situationDraft("erased"),
      situationDraft("later"),
    ]);
    const dir = await archiveDirectory();
    const erase = (local: string, at: string) =>
      recordErasure(sql, `oc:situation:de-autobahn-events:${local}`, at);
    try {
      await buildDailyArchive(sql, { now: () => new Date("2026-09-07T03:30:00Z"), outputDir: dir });
      const dated = path.join(dir, "archive-situation-2026-09-07.parquet");
      const unpruned = await readFile(dated);
      await erase("erased", "2026-09-07T09:00:00Z");
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(1);

      // Restoring size and mtime cannot transfer the receipt to different bytes.
      const pruned = await readFile(dated);
      const second = new Date("2026-09-07T10:00:00Z");
      await utimes(dated, second, second);
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(0);
      await writeFile(dated, Buffer.alloc(pruned.length));
      await utimes(dated, second, second);
      const failed = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await pruneWithdrawnArchives(sql, dir)).toBe(0);
        await expect(stat(dated)).rejects.toThrow("ENOENT");
        expect(await notedFiles()).toEqual([]);
      } finally {
        failed.mockRestore();
      }

      await writeFile(dated, unpruned);
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(1);
      expect(await readIds(dated)).toHaveLength(2);

      await erase("later", "2026-09-08T11:00:00Z");
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(1);
      expect(await readIds(dated)).toEqual(["oc:situation:de-autobahn-events:kept"]);
    } finally {
      await sql`TRUNCATE conditions.federation_tombstone`;
    }
  }, 60_000);

  it("removes a file it cannot free of an erased record, under every name", async () => {
    await writeSituations(sql, "de-autobahn-events", [situationDraft("erased")]);
    const dir = await archiveDirectory();
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await buildDailyArchive(sql, { now: () => new Date("2026-09-07T03:30:00Z"), outputDir: dir });
      await writeFile(path.join(dir, "archive-situation-2026-09-07.parquet"), "not parquet");
      await recordErasure(sql, "oc:situation:de-autobahn-events:erased", "2026-09-07T09:00:00Z");
      expect(await pruneWithdrawnArchives(sql, dir)).toBe(0);
      expect(failed).toHaveBeenCalled();
      const left = (await readdir(dir)).filter((name) => name.startsWith("archive-situation"));
      expect(left).toEqual([]);
      // A set without one of its files is not offered to peers.
      expect(await notedFiles()).toEqual([]);
    } finally {
      failed.mockRestore();
      await sql`TRUNCATE conditions.federation_tombstone`;
    }
  }, 60_000);

  it("keeps the newest nights only, and the latest names", async () => {
    await writeSituations(sql, "de-autobahn-events", [situationDraft("kept")]);
    const dir = await archiveDirectory();
    for (const day of ["2026-09-06", "2026-09-07", "2026-09-08"]) {
      await buildDailyArchive(sql, {
        now: () => new Date(`${day}T03:30:00Z`),
        outputDir: dir,
        keepNights: 2,
      });
    }
    const names = (await readdir(dir)).sort();
    expect(names.filter((n) => n.startsWith("archive-situation"))).toEqual([
      "archive-situation-2026-09-07.parquet",
      "archive-situation-2026-09-08.parquet",
      "archive-situation.parquet",
    ]);
    expect(names.filter((n) => n.includes("2026-09-06"))).toEqual([]);

    await buildDailyArchive(sql, {
      now: () => new Date("2026-09-09T03:30:00Z"),
      outputDir: dir,
      keepNights: 0,
    });
    expect((await readdir(dir)).filter((n) => n.startsWith("archive-situation-"))).toHaveLength(3);
  }, 60_000);

  it("keeps 30 nights unless told otherwise", () => {
    expect(archiveKeepNights({})).toBe(30);
    expect(archiveKeepNights({ OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS: "7" })).toBe(7);
    expect(archiveKeepNights({ OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS: "0" })).toBe(0);
    expect(archiveKeepNights({ OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS: "soon" })).toBe(30);
  });

  it("warns and does not throw when the output dir is unwritable", async () => {
    // Point the output dir at a path *under a regular file* so mkdir fails with
    // ENOTDIR — the job must log and return null, never throw.
    const dir = await archiveDirectory();
    const filePath = path.join(dir, "not-a-dir");
    await writeFile(filePath, "x");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const result = await buildDailyArchive(sql, {
        now: () => new Date("2026-09-07T03:30:00Z"),
        outputDir: path.join(filePath, "sub"),
      });
      expect(result).toBeNull();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  }, 30_000);

  it("reads one snapshot across keyset pages while another transaction changes later records", async () => {
    await writeSituations(sql, "de-autobahn-events", [situationDraft("a"), situationDraft("b")]);
    await sql.begin("isolation level repeatable read read only", async (tx) => {
      const pages = scanRecords(tx, "situation", { at: "2026-09-06T12:00:00Z", pageSize: 1 });
      const idsOf = (page: Record<string, unknown>[] | undefined) => page?.map((r) => r["id"]);
      expect(idsOf((await pages.next()).value ?? undefined)).toEqual([
        "oc:situation:de-autobahn-events:a",
      ]);
      await writeSituations(
        sql,
        "de-autobahn-events",
        [situationDraft("a")],
        "2026-09-06T12:00:00Z",
      );
      expect(idsOf((await pages.next()).value ?? undefined)).toEqual([
        "oc:situation:de-autobahn-events:b",
      ]);
      expect((await pages.next()).done).toBe(true);
    });
  }, 30_000);
});
