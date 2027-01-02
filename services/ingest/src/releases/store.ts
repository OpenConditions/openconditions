import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SecretsKey, TrustMetadata } from "@openconditions/core/server";
import {
  parseRelease,
  releaseContents,
  sha256Schema,
  type Withdrawal,
} from "@openconditions/importer-contract";
import type postgres from "postgres";
import { z } from "zod";
import {
  assertContent,
  contentAt,
  HOST_SUPPORT,
  type Release,
  type ReleaseVoucher,
  readPlainFile,
  sha256,
} from "./release.js";
import type { VerifiedMetadata } from "./trust.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** A release this instance holds, as its row describes it. */
export interface HeldRelease {
  digest: string;
  sequence: number;
  voucher: ReleaseVoucher;
  staged: boolean;
  importedAt: Date;
}

const voucherSchema = z.discriminatedUnion("origin", [
  z.strictObject({ origin: z.literal("image"), sequence: z.int().positive() }),
  z.strictObject({
    origin: z.literal("publisher"),
    publisher: z.string(),
    sequence: z.int().positive(),
  }),
]);

const place = (digest: string) => ({
  table: "importer_release",
  column: "attestation",
  row: digest,
});

interface ReleaseRow {
  digest: string;
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  staged: boolean;
  imported_at: Date;
}

/** What vouches for a row, which only this instance's secrets key can have sealed. */
function heldOf(row: ReleaseRow, key: SecretsKey): HeldRelease {
  const text = key.openText(row, place(row.digest));
  const { sequence, ...voucher } = voucherSchema.parse(JSON.parse(text));
  const { digest, staged, imported_at: importedAt } = row;
  return { digest, sequence, voucher, staged, importedAt };
}

/**
 * Every release whose voucher opens, the newest sequence first. A row that
 * was altered or written by anyone without the key is no release.
 */
export async function heldReleases(sql: Sql, key: SecretsKey): Promise<HeldRelease[]> {
  const rows = await sql<ReleaseRow[]>`
    SELECT digest, attestation_ciphertext AS ciphertext, attestation_iv AS iv,
           attestation_tag AS tag, staged, imported_at
      FROM conditions.importer_release ORDER BY sequence DESC, imported_at DESC`;
  return rows.flatMap((row) => {
    try {
      return [heldOf(row, key)];
    } catch {
      return [];
    }
  });
}

const sealedVoucher = (
  key: SecretsKey,
  digest: string,
  sequence: number,
  voucher: ReleaseVoucher,
) => {
  const { ciphertext, iv, tag } = key.seal(JSON.stringify({ ...voucher, sequence }), place(digest));
  return { ciphertext: Buffer.from(ciphertext), iv: Buffer.from(iv), tag: Buffer.from(tag) };
};

/**
 * Stores a verified release whole: its manifest and each part once, by digest,
 * with the voucher for it sealed beside. Parts already stored are not read again.
 * As `staged` it takes the place of the one staged before; else a staged one is
 * installed by it.
 */
export async function storeRelease(
  tx: postgres.TransactionSql,
  key: SecretsKey,
  release: Release,
  voucher: ReleaseVoucher,
  staged: boolean,
): Promise<void> {
  const contents = new Map(
    releaseContents(release.manifest).map((content) => [content.digest, content.path]),
  );
  const known = await tx<{ digest: string }[]>`
    SELECT digest FROM conditions.release_content
     WHERE digest = ANY(${[release.digest, ...contents.keys()]}::text[])`;
  const stored = new Set(known.map(({ digest }) => digest));
  const keep = (digest: string, data: Buffer) =>
    tx`INSERT INTO conditions.release_content (digest, data) VALUES (${digest}, ${data})
       ON CONFLICT DO NOTHING`;
  if (!stored.has(release.digest)) await keep(release.digest, release.bytes);
  for (const [digest, path] of contents) {
    if (!stored.has(digest)) await keep(digest, await release.read(path));
  }
  const { sequence } = release.manifest;
  const sealed = sealedVoucher(key, release.digest, sequence, voucher);
  if (staged) await tx`UPDATE conditions.importer_release SET staged = false WHERE staged`;
  await tx`
    INSERT INTO conditions.importer_release
      (digest, sequence, attestation_ciphertext, attestation_iv, attestation_tag, staged)
    VALUES (${release.digest}, ${sequence}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag},
            ${staged})
    ON CONFLICT (digest) DO UPDATE SET
      attestation_ciphertext = excluded.attestation_ciphertext,
      attestation_iv = excluded.attestation_iv, attestation_tag = excluded.attestation_tag,
      staged = excluded.staged, imported_at = now()`;
  await tx`
    INSERT INTO conditions.importer_release_content (release, digest)
    SELECT ${release.digest}, unnest(${[...contents.keys()]}::text[])
    ON CONFLICT DO NOTHING`;
}

/**
 * Seals the vouchers of stored releases anew where theirs does not open, for those
 * the publisher's signed metadata lists under the same number and digest: that
 * vouches for them as an import does. Returns their digests. What the
 * metadata does not list, or lists otherwise, stays a release nobody vouches for.
 */
export async function vouchAgain(
  tx: postgres.TransactionSql,
  key: SecretsKey,
  signed: { publisher: string; releases: ReadonlyMap<number, { digest: string }> },
): Promise<string[]> {
  const believed = new Set((await heldReleases(tx, key)).map(({ digest }) => digest));
  const rows = await tx<{ digest: string; sequence: number }[]>`
    SELECT digest, sequence FROM conditions.importer_release ORDER BY sequence`;
  const sealed: string[] = [];
  for (const { digest, sequence } of rows) {
    if (believed.has(digest) || signed.releases.get(sequence)?.digest !== digest) continue;
    const voucher = { origin: "publisher" as const, publisher: signed.publisher };
    const { ciphertext, iv, tag } = sealedVoucher(key, digest, sequence, voucher);
    await tx`
      UPDATE conditions.importer_release SET attestation_ciphertext = ${ciphertext},
             attestation_iv = ${iv}, attestation_tag = ${tag} WHERE digest = ${digest}`;
    sealed.push(digest);
  }
  return sealed;
}

/** Reads one stored part, held to the digest it was asked by. */
async function storedContent(sql: Sql, digest: string): Promise<Buffer> {
  const [row] = await sql<{ data: Buffer }[]>`
    SELECT data FROM conditions.release_content WHERE digest = ${digest}`;
  if (row === undefined) throw new Error(`the content ${digest} is not stored`);
  if (sha256(row.data) !== digest) throw new Error(`the stored content ${digest} was altered`);
  return row.data;
}

const creating = new Set<string>();
const finalName = /^([a-f0-9]{64})(?:\.mjs)?$/;
const partialName = /^[a-f0-9]{64}(?:\.mjs)?\.([1-9]\d{0,8})\.[a-z0-9]+$/;

/** Leave a live writer alone, even another cache object in this process. */
async function abandoned(path: string, pid: number): Promise<boolean> {
  if (creating.has(path)) return false;
  const stat = await lstat(path).catch(() => undefined);
  if (!stat?.isFile() || Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000) return false;
  if (pid === process.pid) return true;
  try {
    // Signal zero tests for a process without sending it anything.
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * The files readers are started from, one for each artifact by its digest.
 * Everything in it can be made again from the database, and nothing in it is
 * believed: a file is used only as the bytes its digest names.
 */
export class ExecutionCache {
  readonly #making = new Map<string, Promise<string>>();

  constructor(private readonly directory: string) {}

  /** The file of an artifact, written anew from `read` unless it is there as it should be. */
  file(
    artifact: { digest: string; bytes: number; target: "node" | "native" },
    read: () => Promise<Buffer>,
  ): Promise<string> {
    const name = `${artifact.digest}${artifact.target === "node" ? ".mjs" : ""}`;
    const making =
      this.#making.get(name) ??
      this.#make(name, artifact, read).finally(() => this.#making.delete(name));
    this.#making.set(name, making);
    return making;
  }

  async #make(
    name: string,
    artifact: { digest: string; bytes: number; target: "node" | "native" },
    read: () => Promise<Buffer>,
  ): Promise<string> {
    const path = join(this.directory, name);
    try {
      assertContent(name, await readPlainFile(path, artifact.bytes), artifact);
      return path;
    } catch {
      // Absent, or not what its name says: it is replaced either way.
    }
    const bytes = await read();
    assertContent(name, bytes, artifact);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const partial = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
    const file = await open(
      partial,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      artifact.target === "node" ? 0o400 : 0o500,
    );
    creating.add(partial);
    try {
      try {
        await file.writeFile(bytes);
      } finally {
        await file.close();
      }
      await rename(partial, path);
      return path;
    } catch (err) {
      await rm(partial, { force: true });
      throw err;
    } finally {
      creating.delete(partial);
    }
  }

  /**
   * Removes the files of no release that is held any more. One that is staged or
   * being tried is held like the installed one, so nothing about to start goes:
   * {@link collectReleases} alone says what nobody needs.
   */
  async tidy(sql: Sql): Promise<void> {
    // Listed first: what is written from here on is not looked at.
    const names = await readdir(this.directory).catch(() => []);
    if (names.length === 0) return;
    const held = await sql<{ digest: string }[]>`
      SELECT DISTINCT digest FROM conditions.importer_release_content
       WHERE digest = ANY(${names.map((name) => name.slice(0, 64))}::text[])`;
    const needed = new Set(held.map(({ digest }) => digest));
    for (const name of names) {
      const path = join(this.directory, name);
      const digest = finalName.exec(name)?.[1];
      const pid = partialName.exec(name)?.[1];
      if ((digest && !needed.has(digest)) || (pid && (await abandoned(path, Number(pid))))) {
        await rm(path, { force: true });
      }
    }
  }
}

/** No release goes by the digest here that this instance's seal vouches for. */
export class UnknownRelease extends Error {}

/** Once held, a release's executables come from its own verified storage, including shared digests. */
export function storedLocator(sql: Sql, cache: ExecutionCache): Release["locate"] {
  return async (artifact) => ({
    ...artifact,
    path: await cache.file(artifact, () => storedContent(sql, artifact.digest)),
  });
}

/** A release whose voucher opens. Every part is checked each time it is read. */
export async function storedRelease(
  sql: Sql,
  key: SecretsKey,
  digest: string,
  cache: ExecutionCache,
): Promise<Release & { held: HeldRelease }> {
  const held = (await heldReleases(sql, key)).find((release) => release.digest === digest);
  if (held === undefined) {
    throw new UnknownRelease(`no release ${digest.slice(0, 12)} is held that anyone vouches for`);
  }
  const bytes = await storedContent(sql, digest);
  const manifest = parseRelease(bytes, HOST_SUPPORT);
  return {
    digest,
    manifest,
    bytes,
    held,
    read: async (path) => {
      const content = contentAt(manifest, path);
      const data = await storedContent(sql, content.digest);
      assertContent(path, data, content);
      return data;
    },
    locate: storedLocator(sql, cache),
  };
}

/**
 * Drops the releases nobody needs any more with the content only they had:
 * all but the installed one, the one before it, the staged one, the ones in
 * `keep`, and those a process at work still runs or is trying.
 */
export async function collectReleases(
  tx: postgres.TransactionSql,
  keep: readonly string[] = [],
): Promise<{ releases: number; contents: number }> {
  const releases = await tx`
    DELETE FROM conditions.importer_release r
     WHERE NOT r.staged AND NOT (r.digest = ANY(${[...keep]}::text[]))
       AND NOT EXISTS (SELECT 1 FROM conditions.instance_state s
                        WHERE r.digest IN (s.release, s.previous_release))
       AND NOT EXISTS (SELECT 1 FROM conditions.ingest_role_lease l
                        WHERE l.release = r.digest AND l.released_at IS NULL
                          AND l.expires_at > clock_timestamp())
       AND NOT EXISTS (SELECT 1 FROM conditions.source_poll_attempt a
                        WHERE a.outcome = 'running' AND r.digest = ANY(a.release_dependencies))
       AND NOT EXISTS (SELECT 1 FROM conditions.release_preflight p
                        WHERE p.release = r.digest AND p.expires_at > clock_timestamp())`;
  const contents = await tx`
    DELETE FROM conditions.release_content c
     WHERE NOT EXISTS (SELECT 1 FROM conditions.importer_release r WHERE r.digest = c.digest)
       AND NOT EXISTS (SELECT 1 FROM conditions.importer_release_content l
                        WHERE l.digest = c.digest)`;
  return { releases: releases.count, contents: contents.count };
}

/** The trust metadata verified last. */
export async function storedTrust(sql: Sql): Promise<VerifiedMetadata[]> {
  const rows = await sql<
    { name: TrustMetadata; version: string; data: Buffer; expires_at: Date }[]
  >`SELECT name, version, data, expires_at FROM conditions.importer_trust`;
  return rows.map(({ name, version, data, expires_at: expiresAt }) => {
    const metadata = { name, version: Number(version), data, expiresAt };
    if (name !== "root") return metadata;
    const [current, ...rotations] = z
      .array(z.string())
      .min(1)
      .parse(JSON.parse(data.toString("utf8")))
      .map((text) => Buffer.from(text, "base64"));
    if (!current) throw new Error("the trusted root was lost");
    return { ...metadata, data: current, rotations };
  });
}

export async function storeTrust(
  tx: postgres.TransactionSql,
  metadata: readonly VerifiedMetadata[],
): Promise<void> {
  for (const { name, version, data, expiresAt, rotations } of metadata) {
    // Keep the entire signed rotation chain in the root row, including in a setup export.
    const bytes =
      name === "root"
        ? Buffer.from(
            JSON.stringify([data, ...(rotations ?? [])].map((root) => root.toString("base64"))),
          )
        : data;
    await tx`
      INSERT INTO conditions.importer_trust (name, version, data, expires_at)
      VALUES (${name}, ${version}, ${bytes}, ${expiresAt})
      ON CONFLICT (name) DO UPDATE SET version = excluded.version, data = excluded.data,
        expires_at = excluded.expires_at, verified_at = now()`;
  }
}

/** Every digest that was ever taken back, with why. */
export async function readWithdrawals(sql: Sql): Promise<Map<string, string>> {
  const rows = await sql<{ digest: string; reason: string }[]>`
    SELECT digest, reason FROM conditions.importer_withdrawal`;
  return new Map(rows.map(({ digest, reason }) => [digest, reason]));
}

/** Notes what was taken back, and returns the digests this instance did not know of yet. */
export async function storeWithdrawals(
  tx: postgres.TransactionSql,
  withdrawn: readonly Withdrawal[],
): Promise<string[]> {
  const added: string[] = [];
  for (const { digest, reason, at } of withdrawn) {
    const [row] = await tx<{ digest: string }[]>`
      INSERT INTO conditions.importer_withdrawal (digest, reason, withdrawn_at)
      VALUES (${sha256Schema.parse(digest)}, ${reason}, ${at})
      ON CONFLICT DO NOTHING RETURNING digest`;
    if (row !== undefined) added.push(row.digest);
  }
  return added;
}
