import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { scanRecords } from "@openconditions/core/server";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  archiveKeepNights,
  buildDailyArchive,
  pruneErasedArchives,
} from "../pipeline/archive-build.js";
import { writeSiteReadings } from "./helpers/flow-series.js";
import { situationDraft, writeSituations } from "./helpers/situations.js";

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
  await sql`TRUNCATE conditions.situation, conditions.archive_erasure CASCADE`;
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
  it("writes one GeoParquet file per record class of the published view, and names each latest", async () => {
    await writeSituations(sql, "de-autobahn-events", [
      situationDraft("open"),
      situationDraft("sa", { provenance: shareAlike }),
    ]);
    await writeSituations(sql, "de-gone", [situationDraft("gone", {}, "de-gone")]);
    await writeSituations(sql, "de-gone", [], "2026-09-06T11:00:00.000Z");

    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    try {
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
      expect(await readIds(result!.situation.path)).toEqual([
        "oc:situation:de-autobahn-events:open",
      ]);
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
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    try {
      const result = await buildDailyArchive(sql, {
        now: () => new Date("2026-09-07T03:30:00Z"),
        outputDir: dir,
      });
      expect(await readIds(result!.situation.path)).toEqual([
        "oc:situation:de-autobahn-events:open",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("archives a change-only reading only while its source still polls", async () => {
    await sql`TRUNCATE conditions.observation_latest, conditions.observation,
      conditions.source, conditions.source_status CASCADE`;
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
      await sql`INSERT INTO conditions.source_status (source, last_success_at, freshness_window_sec)
        VALUES (${source}, ${lastSuccess}, 300)`;
    }
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    try {
      const result = await buildDailyArchive(sql, {
        now: () => new Date("2026-09-07T03:30:00Z"),
        outputDir: dir,
      });
      const rows = (await parquetReadObjects({
        file: await bufferOf(result!.observation.path),
      })) as { id: string; validUntil?: string }[];
      expect(rows.map((r) => r.id)).toEqual([expect.stringContaining("oc:observation:nl-polled:")]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("moves each latest name to the newest build", async () => {
    await writeSituations(sql, "de-autobahn-events", [situationDraft("first")]);
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    try {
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
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("removes an erased record from every earlier night's file", async () => {
    await writeSituations(sql, "de-autobahn-events", [
      situationDraft("kept"),
      situationDraft("erased"),
    ]);
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    const erased = "oc:situation:de-autobahn-events:erased";
    try {
      await buildDailyArchive(sql, { now: () => new Date("2026-09-07T03:30:00Z"), outputDir: dir });
      const firstNight = path.join(dir, "archive-situation-2026-09-07.parquet");
      expect(await readIds(firstNight)).toEqual([
        "oc:situation:de-autobahn-events:erased",
        "oc:situation:de-autobahn-events:kept",
      ]);
      const before = (await parquetReadObjects({ file: await bufferOf(firstNight) })) as Rec[];

      await sql`
        UPDATE conditions.situation
           SET tombstone_reason = 'rights_revoked', tombstoned_at = '2026-09-07T09:00:00Z',
               record = record || jsonb_build_object('tombstone',
                 jsonb_build_object('reason', 'rights_revoked', 'at', '2026-09-07T09:00:00Z'))
         WHERE id = ${erased}`;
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
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("moves the latest name along with the rewritten file it points at", async () => {
    await writeSituations(sql, "de-autobahn-events", [
      situationDraft("kept"),
      situationDraft("erased"),
    ]);
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    try {
      await buildDailyArchive(sql, { now: () => new Date("2026-09-07T03:30:00Z"), outputDir: dir });
      await sql`
        INSERT INTO conditions.federation_tombstone
          (record_id_hash, peer_instance_id, reason, tombstoned_at, expires_at)
        SELECT encode(sha256(convert_to(id,'UTF8')), 'hex'), 'peer.example', 'rights_revoked', '2026-09-07T09:00:00Z', '2026-10-07T09:00:00Z'
          FROM conditions.situation`;
      await sql`UPDATE conditions.situation SET tombstone_reason = 'rights_revoked',
        tombstoned_at = '2026-09-07T09:00:00Z',
        record = jsonb_set(record, '{provenance,originChain}', '[{"instanceId":"peer.example"}]')
        WHERE id = 'oc:situation:de-autobahn-events:kept'`;
      expect(await pruneErasedArchives(sql, dir, "2026-09-07T10:00:00Z")).toBe(0);
      await sql`
        INSERT INTO conditions.federation_tombstone
          (record_id_hash, peer_instance_id, reason, tombstoned_at, expires_at)
        SELECT encode(sha256(convert_to(id,'UTF8')), 'hex'), '', 'rights_revoked', '2026-09-07T09:00:00Z', '2026-10-07T09:00:00Z'
          FROM conditions.situation WHERE id = 'oc:situation:de-autobahn-events:erased'`;
      expect(await pruneErasedArchives(sql, dir, "2026-09-07T10:00:00Z")).toBe(1);
      const latest = path.join(dir, "archive-situation.parquet");
      const dated = path.join(dir, "archive-situation-2026-09-07.parquet");
      expect(await readIds(latest)).toEqual(["oc:situation:de-autobahn-events:kept"]);
      expect((await stat(latest)).ino).toBe((await stat(dated)).ino);
      // A peer checks the rewritten file against what it holds now.
      expect((await notedFiles()).find((f) => f.record_class === "situation")).toMatchObject({
        sha256: await sha256Of(dated),
        bytes: (await stat(dated)).size,
      });
      expect(await pruneErasedArchives(sql, dir, "2026-09-07T10:00:00Z")).toBe(0);
    } finally {
      await sql`TRUNCATE conditions.federation_tombstone`;
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("applies each erasure to the kept files once, not every night it stays in force", async () => {
    await writeSituations(sql, "de-autobahn-events", [
      situationDraft("kept"),
      situationDraft("erased"),
      situationDraft("later"),
    ]);
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    const erase = (local: string, at: string) => sql`
      INSERT INTO conditions.federation_tombstone
        (record_id_hash, peer_instance_id, reason, tombstoned_at, expires_at)
      SELECT encode(sha256(convert_to(id,'UTF8')), 'hex'), '', 'rights_revoked', ${at}, '2026-10-07T09:00:00Z'
        FROM conditions.situation WHERE id = ${`oc:situation:de-autobahn-events:${local}`}`;
    try {
      await buildDailyArchive(sql, { now: () => new Date("2026-09-07T03:30:00Z"), outputDir: dir });
      const dated = path.join(dir, "archive-situation-2026-09-07.parquet");
      await erase("erased", "2026-09-07T09:00:00Z");
      expect(await pruneErasedArchives(sql, dir, "2026-09-07T10:00:00Z")).toBe(1);

      // A file the night's scan would choke on proves it is not read again.
      const good = await readFile(dated);
      await writeFile(dated, "not parquet");
      const failed = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await pruneErasedArchives(sql, dir, "2026-09-08T10:00:00Z")).toBe(0);
        expect(failed).not.toHaveBeenCalled();

        // A new erasure is scanned for, and stays pending while a file fails.
        await erase("later", "2026-09-08T11:00:00Z");
        expect(await pruneErasedArchives(sql, dir, "2026-09-08T12:00:00Z")).toBe(0);
        expect(failed).toHaveBeenCalled();
      } finally {
        failed.mockRestore();
      }
      await writeFile(dated, good);
      expect(await pruneErasedArchives(sql, dir, "2026-09-09T10:00:00Z")).toBe(1);
      expect(await readIds(dated)).toEqual(["oc:situation:de-autobahn-events:kept"]);
    } finally {
      await sql`TRUNCATE conditions.federation_tombstone`;
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("does not read a file built after an erasure's day for it", async () => {
    await writeSituations(sql, "de-autobahn-events", [
      situationDraft("kept"),
      situationDraft("erased"),
    ]);
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    try {
      await buildDailyArchive(sql, { now: () => new Date("2026-09-07T03:30:00Z"), outputDir: dir });
      await sql`
        INSERT INTO conditions.federation_tombstone
          (record_id_hash, peer_instance_id, reason, tombstoned_at, expires_at)
        SELECT encode(sha256(convert_to(id,'UTF8')), 'hex'), '', 'rights_revoked', '2026-09-08T09:00:00Z', '2026-10-08T09:00:00Z'
          FROM conditions.situation WHERE id = 'oc:situation:de-autobahn-events:erased'`;
      // A later night's file the scan would choke on: it was built without the record.
      await writeFile(path.join(dir, "archive-situation-2026-09-09.parquet"), "not parquet");
      const failed = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await pruneErasedArchives(sql, dir, "2026-09-09T10:00:00Z")).toBe(1);
        expect(failed).not.toHaveBeenCalled();
      } finally {
        failed.mockRestore();
      }
      expect(await readIds(path.join(dir, "archive-situation-2026-09-07.parquet"))).toEqual([
        "oc:situation:de-autobahn-events:kept",
      ]);
    } finally {
      await sql`TRUNCATE conditions.federation_tombstone`;
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps the newest nights only, and the latest names", async () => {
    await writeSituations(sql, "de-autobahn-events", [situationDraft("kept")]);
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    try {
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
      expect((await readdir(dir)).filter((n) => n.startsWith("archive-situation-"))).toHaveLength(
        3,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-"));
    try {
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
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("reads one snapshot across keyset pages while another transaction changes later records", async () => {
    await writeSituations(sql, "de-autobahn-events", [situationDraft("a"), situationDraft("b")]);
    await sql.begin("isolation level repeatable read read only", async (tx) => {
      const pages = scanRecords(tx, "situation", { pageSize: 1 });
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
