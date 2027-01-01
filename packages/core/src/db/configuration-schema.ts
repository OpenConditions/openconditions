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
 * Every decision about the instance's configuration, in order: who took it,
 * why, against which revision, what was reviewed and what came of it. `preview`
 * identifies what was decided on; a request made again finds its decision by
 * it and repeats nothing. It holds no credential.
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
    outcome: text("outcome").notNull(),
    review: jsonb("review").notNull(),
    result: jsonb("result").notNull(),
  },
  (t) => [
    index("instance_decision_at_idx").on(t.at),
    uniqueIndex("instance_decision_committed_key")
      .on(t.preview)
      .where(sql`${t.outcome} = 'committed'`),
    check("instance_decision_outcome_check", sql.raw(enumCheckSql("outcome", DECISION_OUTCOMES))),
  ],
);

/**
 * One row, for an installation that was restored from a setup export, and none
 * for any other. Until `resumed_at` it is held: nothing is asked of a publisher,
 * nothing served and no peer answered, so that whatever was denied, revoked or
 * erased since the export is applied first. Afterwards it says since when the data is
 * being collected anew, which tells an empty source from one not read yet.
 */
export const instanceRecovery = conditionsSchema.table(
  "instance_recovery",
  {
    id: smallint("id").primaryKey().default(1),
    /** The SHA-256 of the export's file. */
    exportDigest: text("export_digest").notNull(),
    exportedAt: tstz("exported_at").notNull(),
    exportedRevision: bigint("exported_revision", { mode: "number" }).notNull(),
    restoredAt: tstz("restored_at").notNull().defaultNow(),
    resumedAt: tstz("resumed_at"),
    /** What the export named and could not carry, and what was held back, as it was found. */
    report: jsonb("report").notNull().default({}),
  },
  (t) => [
    check("instance_recovery_id_check", sql`${t.id} = 1`),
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
  /** The families each role would run anew, by role. */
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
