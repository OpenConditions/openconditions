import { enumCheckSql, RECORD_CLASSES, SUB_CLAIM_TYPES } from "@openconditions/model";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  jsonb,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { conditionsSchema, geometryPoint } from "./columns.js";
import { reporter } from "./schema.js";

/** What the evidence ledger records: a report, a vote, or an external resolution. */
export const EVIDENCE_KINDS = [
  "report",
  "confirm",
  "negate",
  "official_match",
  "reviewer_accept",
  "reviewer_reject",
] as const;

/**
 * A signed reaction to a record: a confirm, negate, or flag from one reporter
 * key. The id is the hash of the key and the claim's nonce, so a replayed vote
 * collides on it and the key never shows. The unique constraint enforces one
 * reaction per (record, key, type) so a key cannot stuff the ballot on a
 * single subject. Deleting the reporter deletes its votes.
 */
export const subClaim = conditionsSchema.table(
  "sub_claim",
  {
    id: text("id").primaryKey(),
    subjectClass: text("subject_class").notNull(),
    subjectId: text("subject_id").notNull(),
    claimType: text("claim_type").notNull(),
    keyId: text("key_id").notNull(),
    reason: text("reason"),
    geom: geometryPoint("geom"),
    signature: text("signature").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    unique("sub_claim_subject_class_subject_id_key_id_claim_type_key").on(
      t.subjectClass,
      t.subjectId,
      t.keyId,
      t.claimType,
    ),
    foreignKey({
      name: "sub_claim_key_id_fkey",
      columns: [t.keyId],
      foreignColumns: [reporter.keyId],
    }).onDelete("cascade"),
    index("sub_claim_key_id_idx").on(t.keyId),
    check("sub_claim_claim_type_check", sql.raw(enumCheckSql("claim_type", SUB_CLAIM_TYPES))),
    check("sub_claim_subject_class_check", sql.raw(enumCheckSql("subject_class", RECORD_CLASSES))),
  ],
);

/**
 * A report the instance refused to land: its key, the coarse area cell it
 * named and when it arrived. The report-rate limiter counts refusals beside
 * landed reports, so refused reports cannot outpace the rate either. No
 * evidence: a refusal names no record. Rows outlive the rate window only
 * until the next refusal prunes them, or until the reporter is deleted.
 */
export const reportRefusal = conditionsSchema.table(
  "report_refusal",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    actorKeyId: text("actor_key_id").notNull(),
    cell: text("cell").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: "report_refusal_actor_key_id_fkey",
      columns: [t.actorKeyId],
      foreignColumns: [reporter.keyId],
    }).onDelete("cascade"),
    index("report_refusal_actor_key_id_occurred_at_idx").on(t.actorKeyId, t.occurredAt),
    index("report_refusal_occurred_at_idx").on(t.occurredAt),
  ],
);

/**
 * The append-only, authoritative evidence ledger for a crowd record: one row
 * per admissible piece of evidence (report, confirm, negate, external
 * resolution). The record's evidence summary is a replayable projection of
 * these rows (`evidenceRowsToLedger` + `evaluateEvidence`). A confirm merged
 * from another report names it in `details.merged`, which is how a merged
 * report finds its survivor. `actor_key_id` is a local reporter or null (a
 * peer's delivery, an external resolution); deleting the reporter keeps its
 * evidence and clears the key. A report of a reading names its series in
 * `details.series`: a later reading replaces it there, and what is removed with the
 * series is found by that.
 */
export const reportEvidence = conditionsSchema.table(
  "report_evidence",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    recordClass: text("record_class").notNull(),
    recordId: text("record_id").notNull(),
    componentKey: text("component_key").notNull().default(""),
    evidenceKind: text("evidence_kind").notNull(),
    actorKeyId: text("actor_key_id"),
    sourceId: text("source_id"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    details: jsonb("details").notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [
    foreignKey({
      name: "report_evidence_actor_key_id_fkey",
      columns: [t.actorKeyId],
      foreignColumns: [reporter.keyId],
    }).onDelete("set null"),
    index("report_evidence_record_class_record_id_occurred_at_idx").on(
      t.recordClass,
      t.recordId,
      t.occurredAt,
    ),
    // Supports the per-key report-rate limiter's trailing-window count.
    index("report_evidence_actor_key_id_occurred_at_idx").on(t.actorKeyId, t.occurredAt),
    index("report_evidence_merged_idx")
      .on(sql`(${t.details} ->> 'merged')`)
      .where(sql`${t.details} ? 'merged'`),
    check(
      "report_evidence_evidence_kind_check",
      sql.raw(enumCheckSql("evidence_kind", EVIDENCE_KINDS)),
    ),
    check(
      "report_evidence_record_class_check",
      sql.raw(enumCheckSql("record_class", RECORD_CLASSES)),
    ),
  ],
);
