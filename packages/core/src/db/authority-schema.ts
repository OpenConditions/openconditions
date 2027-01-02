import { enumCheckSql } from "@openconditions/model";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  smallint,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { conditionsSchema, tstz } from "./columns.js";
import { importerRelease } from "./release-schema.js";

/**
 * What one ingest process of a deployment does: the `primary` serves the API,
 * runs the work only one process may run and polls every approved feed not
 * assigned away; the optional `heavy` one polls the feeds assigned to it.
 */
export const INGEST_ROLES = ["primary", "heavy"] as const;
export type IngestRole = (typeof INGEST_ROLES)[number];

/**
 * Who may ask publishers for something: the processes of a deployment and, one
 * at a time beside them, an `operator`'s command.
 */
export const WORK_ROLES = [...INGEST_ROLES, "operator"] as const;
export type WorkRole = (typeof WORK_ROLES)[number];

/**
 * One row: how far the instance's configuration has moved. `revision` advances
 * with every committed change to what the instance may do, so a process learns
 * that something changed without a signal, and an edit made against an older
 * state is refused even where the newer one looks the same.
 * `restricted_revision` is the revision of the last change that took a use
 * away: output assembled since an earlier one may hold what no longer goes out.
 * `release` is the importer release every process runs, and `previous_release`
 * the one it replaced, kept so that it can be gone back to. A pinned release
 * is not replaced by the one a newer image carries. `capacity` is what the
 * operator declared the instance may take up. Without the row, nothing was ever
 * committed.
 */
export const instanceState = conditionsSchema.table(
  "instance_state",
  {
    id: smallint("id").primaryKey().default(1),
    revision: bigint("revision", { mode: "number" }).notNull(),
    restrictedRevision: bigint("restricted_revision", { mode: "number" }).notNull().default(0),
    release: text("release"),
    previousRelease: text("previous_release"),
    releasePinned: boolean("release_pinned").notNull().default(false),
    capacity: jsonb("capacity").notNull().default({}),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "instance_state_release_fkey",
      columns: [t.release],
      foreignColumns: [importerRelease.digest],
    }),
    foreignKey({
      name: "instance_state_previous_release_fkey",
      columns: [t.previousRelease],
      foreignColumns: [importerRelease.digest],
    }),
    index("instance_state_release_idx").on(t.release),
    index("instance_state_previous_release_idx").on(t.previousRelease),
    check("instance_state_id_check", sql`${t.id} = 1`),
    check("instance_state_restricted_check", sql`${t.restrictedRevision} <= ${t.revision}`),
  ],
);

/**
 * Who does each role's work, one row per role that ever ran. The owner renews
 * its lease against the database's clock; another process may take the role
 * only after a release or an expiry plus a margin, and every takeover advances
 * `incarnation`, which each unit of work carries: what an earlier owner still
 * has under way can send and commit nothing more. An expired owner cannot renew
 * itself back, whether or not a successor came.
 */
export const ingestRoleLease = conditionsSchema.table(
  "ingest_role_lease",
  {
    role: text("role").primaryKey(),
    incarnation: bigint("incarnation", { mode: "number" }).notNull(),
    /** The process that holds the role: random per start, for diagnosis and renewal. */
    holder: text("holder").notNull(),
    /** What a replacement must share to take over while the holder still runs. */
    compatibility: text("compatibility").notNull(),
    /** The instance revision the holder last acted on. */
    adoptedRevision: bigint("adopted_revision", { mode: "number" }).notNull().default(0),
    /** The importer release the holder runs, which is kept while it does. */
    release: text("release"),
    /** What the holder says of itself: the feeds it cannot run as committed, and why. */
    report: jsonb("report").notNull().default({}),
    acquiredAt: tstz("acquired_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    /** Set by an owner that stopped with nothing outstanding: the role is free at once. */
    releasedAt: tstz("released_at"),
    /** The one process waiting to take over, and until when that is taken to be so. */
    candidate: text("candidate"),
    candidateExpiresAt: tstz("candidate_expires_at"),
  },
  () => [
    check("ingest_role_lease_role_check", sql.raw(enumCheckSql("role", WORK_ROLES))),
    check("ingest_role_lease_incarnation_check", sql`incarnation > 0`),
    check(
      "ingest_role_lease_candidate_check",
      sql`(candidate IS NULL) = (candidate_expires_at IS NULL)`,
    ),
  ],
);

/**
 * One request to a publisher, written before it is sent and answered for until
 * it certainly ended: `clear_at` is the latest it can still be under way, send
 * delay and the publisher's pacing included. Neither the end of its attempt nor
 * the loss of its owner's lease removes it, since neither ends the request, so
 * no other work of the source starts over it. A confirmed end removes its own
 * row, or keeps it settled until `clear_at` where the publisher asks for a
 * pause, which then only a process that did not send it has to observe.
 */
export const dispatchReservation = conditionsSchema.table(
  "dispatch_reservation",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    sourceId: text("source_id").notNull(),
    /** The part of the source's work it belongs to; see `source_poll_attempt.scope`. */
    scope: text("scope").notNull(),
    attemptId: bigint("attempt_id", { mode: "number" }).notNull(),
    role: text("role").notNull(),
    incarnation: bigint("incarnation", { mode: "number" }).notNull(),
    generation: integer("generation").notNull(),
    host: text("host").notNull(),
    reservedAt: tstz("reserved_at").notNull(),
    clearAt: tstz("clear_at").notNull(),
    settledAt: tstz("settled_at"),
  },
  (t) => [
    index("dispatch_reservation_source_id_clear_at_idx").on(t.sourceId, t.clearAt),
    check("dispatch_reservation_role_check", sql.raw(enumCheckSql("role", WORK_ROLES))),
    check("dispatch_reservation_order_check", sql`${t.clearAt} >= ${t.reservedAt}`),
  ],
);

/**
 * What a publisher with a budget or a long memory was asked for: the requests
 * and response bytes charged since `opened_at`, and until when it is left
 * alone after a refusal. Written before a request is sent, so what a killed
 * process may have spent stays spent. `key` names a host or a feed, never a
 * credential.
 */
export const providerAccount = conditionsSchema.table(
  "provider_account",
  {
    key: text("key").primaryKey(),
    openedAt: tstz("opened_at").notNull(),
    requests: integer("requests").notNull().default(0),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    notBefore: tstz("not_before"),
    /** Refusals in a row, which lengthen the next pause. */
    failures: integer("failures").notNull().default(0),
  },
  () => [
    check(
      "provider_account_nonnegative_check",
      sql`requests >= 0 AND bytes >= 0 AND failures >= 0`,
    ),
  ],
);

/**
 * What is known of each data endpoint of a source: when it was last asked, what of it was
 * last accepted, and until when it vouches for each part of its source. Admission makes
 * the rows of a feed and keeps them to its definition, so there is one before anything
 * it says is stored.
 *
 * `request` is what is asked and as whom, `requested_at` when the last poll that asked
 * began to, and `failures` the polls in a row that were not answered whole. When it is
 * asked next follows from these and the feed's interval now; nothing stores that.
 * `answer_attempt` brought the body that is accepted. A "not modified" confirms that
 * body and leaves it as it is.
 *
 * Each `*_until` is null where the endpoint says nothing of that part, and the Unix epoch
 * where nothing it said of it stands. A part ends with the first of its endpoints
 * (`conditions.source_evidence`). `fresh_until` is the end of the shorter window in which
 * its readings are fused with others. `ended` names the parts the sweep ended and nobody
 * published since: an unchanged answer does not bring them back.
 *
 * `accepted_at` is when all it vouches for was last accepted together, by this server's
 * clock, and from which attempt. `cadence_sec` is the feed's interval its last acceptance
 * was admitted with, of any part. No later edit changes these or an end. Before the first
 * acceptance of a source they are null, and its ends are provisional.
 */
export const sourceEndpoint = conditionsSchema.table(
  "source_endpoint",
  {
    sourceId: text("source_id").notNull(),
    role: text("role").notNull(),
    request: text("request").notNull(),
    requestedAt: tstz("requested_at"),
    failures: integer("failures").notNull().default(0),
    answerAttempt: bigint("answer_attempt", { mode: "number" }),
    confirms: boolean("confirms").notNull(),
    readingsUntil: tstz("readings_until"),
    offersUntil: tstz("offers_until"),
    recordsUntil: tstz("records_until"),
    freshUntil: tstz("fresh_until"),
    ended: text("ended").array().notNull().default(sql`'{}'`),
    acceptedAt: tstz("accepted_at"),
    acceptedAttempt: bigint("accepted_attempt", { mode: "number" }),
    cadenceSec: integer("cadence_sec"),
  },
  (t) => [
    primaryKey({ name: "source_endpoint_pkey", columns: [t.sourceId, t.role] }),
    check("source_endpoint_failures_check", sql`${t.failures} >= 0`),
    check("source_endpoint_ended_check", sql`${t.ended} <@ ARRAY['offers', 'records']`),
    check(
      "source_endpoint_accepted_check",
      sql`num_nulls(${t.acceptedAt}, ${t.acceptedAttempt}) IN (0, 2) AND (${t.acceptedAt} IS NULL OR ${t.cadenceSec} IS NOT NULL)`,
    ),
  ],
);

/**
 * The raw files of a source that may be kept no longer, by the process role
 * whose archive volume they lie on: only that role reaches its volume, so a
 * role that is stopped leaves its row open. `completed_at` is set once the
 * volume holds nothing of the source and no poll that could still write there
 * is left from before the request.
 */
export const rawPurge = conditionsSchema.table(
  "raw_purge",
  {
    sourceId: text("source_id").notNull(),
    role: text("role").notNull(),
    requestedAt: tstz("requested_at").notNull().defaultNow(),
    /** The primary's generation names new files on every volume after the lift. */
    generation: uuid("generation").notNull().defaultRandom(),
    /** Archive-only restrictions do not invalidate the current acquisition cache. */
    cacheGeneration: uuid("cache_generation"),
    /** A lift ends this restriction, never the outstanding removal. */
    active: boolean("active").notNull().default(true),
    throughAttempt: bigint("through_attempt", { mode: "number" }).notNull().default(0),
    includeCache: boolean("include_cache").notNull(),
    completedAt: tstz("completed_at"),
  },
  (t) => [
    primaryKey({ name: "raw_purge_pkey", columns: [t.sourceId, t.role] }),
    check("raw_purge_role_check", sql.raw(enumCheckSql("role", INGEST_ROLES))),
  ],
);

/** A document removal still owed for this exact revision, even if a lift has since committed. */
export const checkpointPurge = conditionsSchema.table(
  "checkpoint_purge",
  {
    sourceId: text("source_id").notNull(),
    scope: text("scope").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ name: "checkpoint_purge_pkey", columns: [t.sourceId, t.scope] })],
);

/** In-flight storage, shared by every ingest process. A writer pins its row until commit. */
export const storageReservation = conditionsSchema.table(
  "storage_reservation",
  {
    id: uuid("id").primaryKey(),
    role: text("role").notNull(),
    incarnation: bigint("incarnation", { mode: "number" }).notNull(),
    holder: text("holder").notNull(),
    volume: text("volume").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
  },
  (t) => [
    check("storage_reservation_role_check", sql.raw(enumCheckSql("role", WORK_ROLES))),
    check("storage_reservation_positive_check", sql`${t.bytes} > 0 AND ${t.incarnation} > 0`),
  ],
);

/**
 * What a high-volume feed takes here, one row per source, and how far the trials
 * are that measure it. `measured_at` is when the reader and role named here were
 * measured. `sample` is the last measurement there was, whoever's: until a new
 * reader has one of its own it only says what the same requests transferred.
 *
 * A trial is noted before its first request: `failures` counts the ones in a row
 * without a measurement, and none begins before `retry_at`. `attempt_id` names one
 * nobody has seen end, as after a crash or a rollback. Another approval starts anew.
 * `over_limit` is the operator's limit that a finished measurement does not fit.
 */
export const storageQualification = conditionsSchema.table(
  "storage_qualification",
  {
    sourceId: text("source_id").primaryKey(),
    reading: text("reading").notNull(),
    role: text("role").notNull(),
    generation: integer("generation").notNull(),
    attemptId: bigint("attempt_id", { mode: "number" }),
    failures: integer("failures").notNull().default(0),
    retryAt: tstz("retry_at"),
    measuredAt: tstz("measured_at"),
    sample: jsonb("sample"),
    overLimit: jsonb("over_limit"),
  },
  (t) => [
    check("storage_qualification_role_check", sql.raw(enumCheckSql("role", INGEST_ROLES))),
    check("storage_qualification_failures_check", sql`${t.failures} >= 0`),
    check(
      "storage_qualification_measured_check",
      sql`${t.measuredAt} IS NULL OR (${t.sample} IS NOT NULL AND ${t.failures} = 0 AND ${t.retryAt} IS NULL AND ${t.attemptId} IS NULL)`,
    ),
    check(
      "storage_qualification_over_check",
      sql`${t.overLimit} IS NULL OR ${t.measuredAt} IS NOT NULL`,
    ),
  ],
);
