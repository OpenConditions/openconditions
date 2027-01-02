/**
 * The static archive an outbox page points to once a reader's cursor is beyond
 * its live window: the latest nightly file of each record class
 * (`conditions.archive_file`, noted by the ingest's archive build), named in
 * the signed page with its SHA-256 and size, so each file is as trustworthy
 * as the page though any mirror may serve it.
 */
import type { RecordClass } from "@openconditions/model";
import type postgres from "postgres";

/** The archive's classes: features before what refers to them. */
const ARCHIVE_CLASSES: readonly RecordClass[] = ["feature", "situation", "offer", "observation"];

export interface ArchiveFile {
  url: string;
  /** The file's SHA-256, hex. */
  sha256: string;
  bytes: number;
}

export interface ArchiveManifest {
  /** When the night's build began: the archive holds what was current then. */
  builtAt: string;
  files: Record<RecordClass, ArchiveFile>;
}

/** The latest archive under `baseUrl`; undefined until a night noted every class. */
export async function loadArchive(
  sql: postgres.Sql,
  baseUrl: string,
): Promise<ArchiveManifest | undefined> {
  const rows = await sql<
    {
      record_class: RecordClass;
      file_name: string;
      sha256: string;
      bytes: string;
      built_at: Date;
    }[]
  >`SELECT record_class, file_name, sha256, bytes::text AS bytes, built_at
      FROM conditions.archive_file`;
  const first = rows[0];
  if (
    first === undefined ||
    !ARCHIVE_CLASSES.every((cls) => rows.some((r) => r.record_class === cls))
  ) {
    return undefined;
  }
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const builtAt = rows.reduce((at, r) => (r.built_at < at ? r.built_at : at), first.built_at);
  return {
    builtAt: builtAt.toISOString(),
    files: Object.fromEntries(
      rows.map((r) => [
        r.record_class,
        {
          url: `${base}/${encodeURIComponent(r.file_name)}`,
          sha256: r.sha256,
          bytes: Number(r.bytes),
        },
      ]),
    ) as Record<RecordClass, ArchiveFile>,
  };
}
