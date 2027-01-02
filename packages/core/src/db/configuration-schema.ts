import { enumCheckSql } from "@openconditions/model";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  primaryKey,
  smallint,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { INGEST_ROLES } from "./authority-schema.js";
import { conditionsSchema, tstz } from "./columns.js";

/**
 * The feeds the operator selected, each with what was set for it here. A row
 * asks for a feed; only its `source_approval` permits it. `cadence` lengthens
 * the interval of single endpoint roles, in seconds, and `options` lowers what
 * the catalogue allows and narrows what is kept: neither can ask a publisher for
 * more than it does.
 */
export const feedSetting = conditionsSchema.table(
  "feed_setting",
  {
    sourceId: text("source_id").primaryKey(),
    role: text("role").notNull().default("primary"),
    paused: boolean("paused").notNull().default(false),
    cadence: jsonb("cadence").notNull().default({}),
    options: jsonb("options").notNull().default({}),
  },
  () => [check("feed_setting_role_check", sql.raw(enumCheckSql("role", INGEST_ROLES)))],
);

/** Feeds this instance defines itself, each as the region file of its domain would hold it. */
export const localFeed = conditionsSchema.table("local_feed", {
  sourceId: text("source_id").primaryKey(),
  domain: text("domain").notNull(),
  region: text("region").notNull(),
  definition: jsonb("definition").notNull(),
});

/** What became of a decision: in force, in force only where it takes away, or not at all. */
export const DECISION_OUTCOMES = ["committed", "restricted", "refused"] as const;
export type DecisionOutcome = (typeof DECISION_OUTCOMES)[number];

/**
 * One administration request name can start work only once. The keyed fingerprint
 * identifies an exact retry without keeping the body. An unnamed apply uses its
 * preview digest here only once the decision takes effect.
 */
export const instanceRequest = conditionsSchema.table("instance_request", {
  name: text("name").primaryKey(),
  fingerprint: text("fingerprint").notNull(),
});

/**
 * Every decision about the instance's configuration, in order: who took it,
 * why, against which revision, what was reviewed and what came of it. `preview`
 * identifies what was decided on; a request made again finds its decision by
 * it and repeats nothing. `request` is the name whoever asked gave their
 * attempt, by which they find what became of it when its answer was lost. It
 * holds no credential.
 */
export const instanceDecision = conditionsSchema.table(
  "instance_decision",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    at: tstz("at").notNull().defaultNow(),
    actor: text("actor").notNull(),
    reason: text("reason").notNull(),
    action: text("action").notNull(),
    baseRevision: bigint("base_revision", { mode: "number" }).notNull(),
    /** The revision it is in force from; null for one that changed nothing. */
    revision: bigint("revision", { mode: "number" }),
    preview: text("preview"),
    request: text("request"),
    outcome: text("outcome").notNull(),
    review: jsonb("review").notNull(),
    result: jsonb("result").notNull(),
  },
  (t) => [
    index("instance_decision_at_idx").on(t.at),
    // One that changed nothing is in force from no revision, and may be made again.
    uniqueIndex("instance_decision_committed_key")
      .on(t.preview)
      .where(sql`${t.outcome} = 'committed' AND ${t.revision} IS NOT NULL`),
    uniqueIndex("instance_decision_request_key").on(t.request).where(sql`${t.request} IS NOT NULL`),
    check("instance_decision_outcome_check", sql.raw(enumCheckSql("outcome", DECISION_OUTCOMES))),
  ],
);

/** What an installation was restored from: an export of its setup alone, or a backup of its database. */
export const RECOVERY_ORIGINS = ["setup", "database"] as const;
export type RecoveryOrigin = (typeof RECOVERY_ORIGINS)[number];

/**
 * One row, for an installation that was restored, and none for any other.
 * Until `resumed_at` it is held: nothing is asked of a publisher, nothing served
 * and no peer answered, so that whatever was denied, revoked or erased since what
 * it was restored from is applied first. Afterwards it says since when the data is
 * being collected anew, which tells an empty source from one not read yet.
 */
export const instanceRecovery = conditionsSchema.table(
  "instance_recovery",
  {
    id: smallint("id").primaryKey().default(1),
    origin: text("origin").notNull().default("setup"),
    /** The SHA-256 of the export's file; null for a backup of the database. */
    exportDigest: text("export_digest"),
    exportedAt: tstz("exported_at").notNull(),
    exportedRevision: bigint("exported_revision", { mode: "number" }).notNull(),
    restoredAt: tstz("restored_at").notNull().defaultNow(),
    resumedAt: tstz("resumed_at"),
    /** What the export named and could not carry, and what was held back, as it was found. */
    report: jsonb("report").notNull().default({}),
  },
  (t) => [
    check("instance_recovery_id_check", sql`${t.id} = 1`),
    check("instance_recovery_origin_check", sql.raw(enumCheckSql("origin", RECOVERY_ORIGINS))),
    check(
      "instance_recovery_digest_check",
      sql`(${t.origin} = 'setup') = (${t.exportDigest} IS NOT NULL)`,
    ),
    check("instance_recovery_order_check", sql`${t.resumedAt} >= ${t.restoredAt}`),
  ],
);

/**
 * A release a change is about to install, which every process at work is asked
 * to try first: whoever renews its lease meanwhile starts the readers in question
 * and answers in `release_preflight_answer`. Nothing is installed by it.
 */
export const releasePreflight = conditionsSchema.table("release_preflight", {
  id: text("id").primaryKey(),
  release: text("release").notNull(),
  /** By role, the slots to check and the families to start anew. */
  families: jsonb("families").notNull(),
  requestedAt: tstz("requested_at").notNull().defaultNow(),
  expiresAt: tstz("expires_at").notNull(),
});

/** What one owner of a role found when it tried a release. */
export const releasePreflightAnswer = conditionsSchema.table(
  "release_preflight_answer",
  {
    preflight: text("preflight").notNull(),
    role: text("role").notNull(),
    incarnation: bigint("incarnation", { mode: "number" }).notNull(),
    /** Why it cannot run the release; null when it can. */
    problem: text("problem"),
    answeredAt: tstz("answered_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "release_preflight_answer_preflight_fkey",
      columns: [t.preflight],
      foreignColumns: [releasePreflight.id],
    }).onDelete("cascade"),
    primaryKey({
      name: "release_preflight_answer_pkey",
      columns: [t.preflight, t.role, t.incarnation],
    }),
    check("release_preflight_answer_role_check", sql.raw(enumCheckSql("role", INGEST_ROLES))),
  ],
);
