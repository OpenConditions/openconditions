import { ACCESS_MODES, enumCheckSql, SOURCE_TIERS } from "@openconditions/model";
import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, jsonb, text, uuid } from "drizzle-orm/pg-core";
import { type SourceExit, withheldExitsSql } from "../source-exits.js";
import { bytea, conditionsSchema, sealedSecretCheck, tstz } from "./columns.js";

/**
 * The feed catalogue as the database sees it: one row per source the ingest
 * service has loaded, refreshed at every boot. SQL that needs a source's
 * rights, tier, licence or freshness window joins here. Rows of sources no
 * longer loaded stay, inactive, because their records still name them; no
 * record table holds a foreign key to it, since crowd and peer records carry
 * source ids no local catalogue knows.
 */
export const source = conditionsSchema.table(
  "source",
  {
    id: text("id").primaryKey(),
    domain: text("domain").notNull(),
    format: text("format").notNull(),
    /** What the source publishes, from its domain's product list. */
    product: text("product").notNull(),
    accessMode: text("access_mode").notNull(),
    tier: text("tier").notNull(),
    /** Null for a source of no single country (`eu`, `global`). */
    country: text("country"),
    subdivision: text("subdivision"),
    operator: text("operator").notNull(),
    license: text("license").notNull(),
    licenseUrl: text("license_url"),
    attribution: text("attribution").notNull(),
    creditName: text("credit_name"),
    creditUrl: text("credit_url"),
    creditNotice: text("credit_notice"),
    /** What the source's current definition declares; never the authority for a use. */
    rights: jsonb("rights"),
    /**
     * What the source's data may be used for now: the permission of each use,
     * the duties that go with it, the uses the operator denied and what the
     * definition would allow again but may not (`StandingPolicy`). It outlives
     * the definition: one that disappears, is disabled or rolled back leaves it
     * alone, and only a review that covers the retained material widens it. A
     * row written without one has nothing established.
     */
    effectivePolicy: jsonb("effective_policy")
      .notNull()
      .default({
        permissions: {
          display: "unknown",
          redistribute: "unknown",
          derive: "unknown",
          retain: "unknown",
          commercial: "unknown",
        },
        duties: { attributionRequired: null, changeNotice: null, shareAlike: false, notices: [] },
        denied: [],
        hold: null,
      }),
    /** Why the policy is what it is: `declared`, `terms`, `evidence`, `operator` or `restored`. */
    effectiveReason: text("effective_reason").notNull().default("declared"),
    /** Fence for grants, including a denial followed immediately by a restoration. */
    policyGeneration: bigint("policy_generation", { mode: "number" }).notNull().default(0),
    /** When what the policy allows last changed. */
    effectiveSince: tstz("effective_since").notNull().defaultNow(),
    /**
     * The exits the effective policy closes to the source's data
     * (`SOURCE_EXITS`): what every statement that lets data out tests. The
     * database works it out from the policy, so no writer can leave it behind.
     */
    withheld: text("withheld")
      .array()
      .$type<SourceExit[]>()
      .notNull()
      .generatedAlwaysAs(sql.raw(withheldExitsSql('"effective_policy"'))),
    /**
     * When the `copy` exit last closed: the policy change that withholds the
     * source sets it, as does the source's creation when it is added withheld,
     * and the exit opening clears it. A record stored before it may have
     * reached a federation peer or an archive; one stored since never did
     * (`federation_was_shared`). Null while the exit is open.
     */
    copyWithheldSince: tstz("copy_withheld_since"),
    /** Outputs still owed removal. A wider selection cannot cancel an earlier deletion. */
    pendingRemoval: jsonb("pending_removal"),
    /**
     * The withheld exits, tier and licence registry classification
     * (`publicLicenseClassification`) this source's fused rows were last
     * refreshed under, set once every canonical feature it has readings on
     * has been refreshed; null until then. Where they differ from the
     * current ones, the ingest service refreshes those fusions.
     */
    fusionWithheld: text("fusion_withheld").array().$type<SourceExit[]>(),
    fusionTier: text("fusion_tier"),
    fusionLicenses: text("fusion_licenses"),
    /**
     * Whether this source was stale when its fusions were last brought in step
     * with that, the return (`source_status.fresh_since`) they took in, and whether
     * a peer's readings of it were shown then (`conditions.source_is_received`). Null
     * until it first lapsed or changed hands: what it writes is fused as fresh.
     */
    fusionStale: boolean("fusion_stale"),
    fusionFreshSince: tstz("fusion_fresh_since"),
    fusionReceived: boolean("fusion_received"),
    cadenceSec: integer("cadence_sec").notNull(),
    freshnessWindowSec: integer("freshness_window_sec").notNull(),
    rawRetention: text("raw_retention"),
    extrasAllow: text("extras_allow").array().notNull().default(sql`'{}'::text[]`),
    extrasFederate: boolean("extras_federate").notNull().default(false),
    laneNumbering: text("lane_numbering"),
    parentSourceId: text("parent_source_id"),
    policyIds: text("policy_ids").array(),
    selectionState: text("selection_state"),
    active: boolean("active").notNull().default(true),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("source_withheld_idx").using("gin", t.withheld),
    check("source_access_mode_check", sql.raw(enumCheckSql("access_mode", ACCESS_MODES))),
    check("source_tier_check", sql.raw(enumCheckSql("tier", SOURCE_TIERS))),
  ],
);

/**
 * An account's OAuth2 grant (`oauth2-authorization-code` auth), by the name
 * its feeds share: the operator's login creates it, and every refresh
 * replaces the refresh token the provider rotated. It is state, not
 * configuration, so it lives here rather than in the environment, and the
 * first process to reserve a version is the only one that may refresh it.
 * A reservation never expires into permission to reuse a possibly spent token.
 * `rejected_at` marks a refused or inconclusive exchange. Only a new
 * login can resume it. Both tokens are stored sealed with
 * the instance's secrets key (AES-256-GCM, bound to the grant key and the
 * token's column), never in clear.
 */
export const oauthGrant = conditionsSchema.table(
  "oauth_grant",
  {
    grantKey: text("grant_key").primaryKey(),
    version: uuid("version").notNull().defaultRandom(),
    refreshStartedAt: tstz("refresh_started_at"),
    refreshTokenCiphertext: bytea("refresh_token_ciphertext").notNull(),
    refreshTokenIv: bytea("refresh_token_iv").notNull(),
    refreshTokenTag: bytea("refresh_token_tag").notNull(),
    refreshIssuedAt: tstz("refresh_issued_at").notNull(),
    accessTokenCiphertext: bytea("access_token_ciphertext"),
    accessTokenIv: bytea("access_token_iv"),
    accessTokenTag: bytea("access_token_tag"),
    accessExpiresAt: tstz("access_expires_at"),
    rejectedAt: tstz("rejected_at"),
    lastError: text("last_error"),
    lastErrorAt: tstz("last_error_at"),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  () => [
    check("oauth_grant_refresh_token_check", sealedSecretCheck("refresh_token")),
    check("oauth_grant_access_token_check", sealedSecretCheck("access_token")),
  ],
);

/** Why an approved source's work stands still. */
export const FEED_BLOCKS = ["paused", "withdrawn", "recovering", "unused", "received"] as const;
export type FeedBlock = (typeof FEED_BLOCKS)[number];

/**
 * What the operator approved for each
 * source it was once allowed to contact, apart from the catalogue's own
 * `active` flag. `review` is the accepted fingerprint of the source's terms
 * and resources, null once the approval ended. Ending one advances `epoch`,
 * which is part of every reviewed value, so going back to an earlier
 * catalogue or configuration cannot revive it. `reviewed` keeps the last
 * accepted description, to show what changed since. `delegated` says the heavy
 * process polls the source, which that process checks before it starts.
 * `execution` identifies how the approved source is read, apart from its
 * schedule, and `generation` advances whenever that changes, back to an earlier
 * one included: work admitted under another generation ends without effect.
 * `schedule` is the timing new work is admitted under; work under way finishes
 * at its own. `blocked` says why the source's work stands still although it is
 * approved: its operator paused it, its publisher withdrew the importer that
 * reads it, the instance was restored and is still held, what is selected of
 * it serves nothing it is collected for, or a peer speaks for it here
 * (`source_authority`, whose every change moves this along). `accounts` names the provider accounts
 * whose credentials its work goes by, so that revoking one ends that work without
 * the catalogue being read.
 * It holds no credential, and a source never approved has no row.
 */
export const sourceApproval = conditionsSchema.table(
  "source_approval",
  {
    sourceId: text("source_id").primaryKey(),
    epoch: integer("epoch").notNull().default(0),
    review: text("review"),
    reviewed: jsonb("reviewed").notNull(),
    delegated: boolean("delegated").notNull().default(false),
    execution: text("execution"),
    generation: integer("generation").notNull().default(0),
    schedule: text("schedule"),
    blocked: text("blocked"),
    accounts: text("accounts").array().notNull().default(sql`'{}'::text[]`),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  () => [
    check("source_approval_blocked_check", sql.raw(enumCheckSql("blocked", FEED_BLOCKS))),
    check("source_approval_epoch_check", sql`epoch >= 0`),
    check("source_approval_delegated_check", sql`review IS NOT NULL OR NOT delegated`),
    check(
      "source_approval_execution_check",
      sql`review IS NULL OR (execution IS NOT NULL AND schedule IS NOT NULL)`,
    ),
  ],
);
