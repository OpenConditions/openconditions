import { enumCheckSql } from "@openconditions/model";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import { bytea, conditionsSchema, sealedSecretCheck, tstz } from "./columns.js";

/** Who vouches for a release: the image that carries it, or a publisher's signature. */
export const RELEASE_ORIGINS = ["image", "publisher"] as const;
export type ReleaseOrigin = (typeof RELEASE_ORIGINS)[number];

/**
 * The bytes importer releases are made of, each once by its SHA-256: manifests,
 * readers, catalogue files. That they are stored says nothing of who made them.
 * A row goes once no release lists it.
 */
export const releaseContent = conditionsSchema.table(
  "release_content",
  {
    digest: text("digest").primaryKey(),
    data: bytea("data").notNull(),
  },
  (t) => [
    check("release_content_digest_check", sql`${t.digest} = encode(sha256(${t.data}), 'hex')`),
    check(
      "release_content_size_check",
      sql`octet_length(${t.data}) BETWEEN 1 AND ${sql.raw(String(64 * 1024 * 1024))}`,
    ),
  ],
);

/**
 * The importer releases this instance holds whole, by the digest of their
 * manifest. `attestation` is sealed with the instance's secrets key when the
 * release was verified, and says who vouched for it: without one that opens,
 * nothing of the row is run, so writing to the database alone brings in no code.
 * At most one release is `staged`: imported and not installed yet.
 */
export const importerRelease = conditionsSchema.table(
  "importer_release",
  {
    digest: text("digest").primaryKey(),
    sequence: integer("sequence").notNull(),
    attestationCiphertext: bytea("attestation_ciphertext").notNull(),
    attestationIv: bytea("attestation_iv").notNull(),
    attestationTag: bytea("attestation_tag").notNull(),
    staged: boolean("staged").notNull().default(false),
    importedAt: tstz("imported_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "importer_release_digest_fkey",
      columns: [t.digest],
      foreignColumns: [releaseContent.digest],
    }),
    index("importer_release_sequence_idx").on(t.sequence),
    check("importer_release_sequence_check", sql`${t.sequence} > 0`),
    check("importer_release_attestation_check", sealedSecretCheck("attestation")),
  ],
);

/** What a release is made of beside its manifest. */
export const importerReleaseContent = conditionsSchema.table(
  "importer_release_content",
  {
    release: text("release").notNull(),
    digest: text("digest").notNull(),
  },
  (t) => [
    foreignKey({
      name: "importer_release_content_release_fkey",
      columns: [t.release],
      foreignColumns: [importerRelease.digest],
    }).onDelete("cascade"),
    foreignKey({
      name: "importer_release_content_digest_fkey",
      columns: [t.digest],
      foreignColumns: [releaseContent.digest],
    }),
    primaryKey({ name: "importer_release_content_pkey", columns: [t.release, t.digest] }),
    index("importer_release_content_digest_idx").on(t.digest),
  ],
);

/** The signed metadata that says which releases are trusted now. */
export const TRUST_METADATA = ["root", "timestamp", "snapshot", "targets"] as const;
export type TrustMetadata = (typeof TRUST_METADATA)[number];

/**
 * The newest trust metadata of the importers' publisher this instance has
 * verified, kept across every rollback: older metadata is refused against it. The
 * root it all goes back to is a file of the deployment, never a row.
 */
export const importerTrust = conditionsSchema.table(
  "importer_trust",
  {
    name: text("name").primaryKey(),
    version: bigint("version", { mode: "number" }).notNull(),
    data: bytea("data").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    verifiedAt: tstz("verified_at").notNull().defaultNow(),
  },
  () => [check("importer_trust_name_check", sql.raw(enumCheckSql("name", TRUST_METADATA)))],
);

/**
 * The digests the publisher took back. A row is never removed: what was
 * withdrawn once stays so, whatever older or newer metadata says.
 */
export const importerWithdrawal = conditionsSchema.table("importer_withdrawal", {
  digest: text("digest").primaryKey(),
  reason: text("reason").notNull(),
  withdrawnAt: tstz("withdrawn_at").notNull(),
  learnedAt: tstz("learned_at").notNull().defaultNow(),
});
