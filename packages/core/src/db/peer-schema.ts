import {
  enumCheckSql,
  FUSED_SOURCE_IDS,
  RECORD_CLASSES,
  TOMBSTONE_REASONS,
} from "@openconditions/model";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  smallint,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { conditionsSchema, geometry, tstz, xid8 } from "./columns.js";

/**
 * What this instance lets each peer have of its sources: one row per
 * selection a peer asked for and was granted. It holds no record of what the
 * peer read, so a peer reading more costs this instance no write. Whatever
 * the row binds changing (the source's rights, its epoch) raises
 * `generation`, which voids every answer given before. A closed grant is kept
 * while the peer may still hold what it received under it, to be told of
 * erasures, and one asked for again is the same row under another generation.
 */
export const federationGrant = conditionsSchema.table(
  "federation_grant",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The instance the grant is for. */
    audience: text("audience").notNull(),
    sourceId: text("source_id").notNull(),
    selection: jsonb("selection").notNull(),
    selectionHash: text("selection_hash").notNull(),
    generation: integer("generation").notNull().default(1),
    /** Every generation through this one lost permission to retain events, even after reissue. */
    withdrawnThrough: integer("withdrawn_through").notNull().default(0),
    /** The source's version when the audience was first given the selection: what was erased by then it never had. */
    sinceVersion: bigint("since_version", { mode: "number" }).notNull(),
    rightsDigest: text("rights_digest").notNull(),
    epoch: uuid("epoch").notNull(),
    issuedAt: tstz("issued_at").notNull(),
    expiresAt: tstz("expires_at").notNull(),
    closedAt: tstz("closed_at"),
    closedReason: text("closed_reason"),
  },
  (t) => [
    unique("federation_grant_audience_source_id_selection_hash_key").on(
      t.audience,
      t.sourceId,
      t.selectionHash,
    ),
    index("federation_grant_audience_id_idx").on(t.audience, t.id).where(sql`closed_at IS NULL`),
    index("federation_grant_closed_at_idx").on(t.closedAt).where(sql`closed_at IS NOT NULL`),
    index("federation_grant_audience_selection_hash_idx").on(t.audience, t.selectionHash),
    index("federation_grant_source_id_idx").on(t.sourceId),
    check(
      "federation_grant_closed_check",
      sql.raw(
        "(closed_at IS NULL) = (closed_reason IS NULL) AND (closed_reason IS NULL OR closed_reason IN ('denied', 'withdrawn', 'expired', 'released'))",
      ),
    ),
  ],
);

/**
 * Who speaks for a source here, for a source where it was chosen: this
 * instance's own collection (`origin` null) or one named peer. A source
 * without a row is this instance's own. Whoever speaks for it alone fetches
 * it and passes it on (`conditions.source_is_own`). Every id the source is known by has a
 * row, under the id it was chosen by (`logical_id`), and all of them change
 * together. `generation` rises with every change: what was asked for under an
 * earlier one lands no more.
 *
 * What is shown follows the choice only once the chosen origin has been read
 * whole: `shown_origin` and `shown_generation` name whose records are shown
 * until then, each as long as it stands by itself, and equal the choice from
 * then on (`conditions.source_is_received`). What every instance makes for
 * itself, its crowd's reports and its fused records, can have no row.
 */
export const sourceAuthority = conditionsSchema.table(
  "source_authority",
  {
    sourceId: text("source_id").primaryKey(),
    logicalId: text("logical_id").notNull(),
    origin: text("origin"),
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    /** All selection hashes required for a handover, including requests the peer refused. */
    requiredSelections: text("required_selections").array().notNull().default(sql`'{}'::text[]`),
    shownOrigin: text("shown_origin"),
    shownGeneration: bigint("shown_generation", { mode: "number" }).notNull().default(0),
    chosenAt: tstz("chosen_at").notNull(),
    chosenBy: text("chosen_by").notNull(),
  },
  (t) => [
    index("source_authority_logical_id_idx").on(t.logicalId),
    check(
      "source_authority_shown_check",
      sql`${t.shownGeneration} <= ${t.generation}
        AND (${t.shownGeneration} < ${t.generation} OR ${t.shownOrigin} IS NOT DISTINCT FROM ${t.origin})`,
    ),
    check(
      "source_authority_source_id_check",
      sql.raw(
        `source_id NOT IN (${["crowd", ...FUSED_SOURCE_IDS].map((id) => `'${id}'`).join(", ")})`,
      ),
    ),
  ],
);

/**
 * The history each peer last answered from: the epoch of its journal and when
 * that began. Two installations of one instance, as a restored one and the one
 * it replaces, answer alike but for this. The one that began later is the peer
 * from then on, and the other's answers are refused, whoever is reached first.
 */
export const peerHistory = conditionsSchema.table("peer_history", {
  peerInstanceId: text("peer_instance_id").primaryKey(),
  epoch: uuid("epoch").notNull(),
  startedAt: tstz("started_at").notNull(),
  seenAt: tstz("seen_at").notNull().defaultNow(),
});

/** Physical disposal of already suppressed peer data. The instance revision
 * orders the batches. Each cursor advances in the deletion transaction.
 * Setup exports need only the standing digests, never these local cursors. */
export const peerErasure = conditionsSchema.table(
  "peer_erasure",
  {
    origin: text("origin").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    digests: text("digests").array().notNull(),
    afterEvent: jsonb("after_event"),
    afterRecord: bigint("after_record", { mode: "number" }),
    afterSeries: bigint("after_series", { mode: "number" }),
    lastTurn: tstz("last_turn").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "peer_erasure_pkey", columns: [t.origin, t.revision] })],
);

/** Last reset applied per webhook scope. A recreated lease can cross it
 * again even after the receiver has read every affected grant anew. */
export const peerPushReset = conditionsSchema.table(
  "peer_push_reset",
  {
    origin: text("origin").notNull(),
    scope: text("scope").notNull(),
    epoch: uuid("epoch").notNull(),
    txid: xid8("txid").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ name: "peer_push_reset_pkey", columns: [t.origin, t.scope] }),
    foreignKey({
      name: "peer_push_reset_origin_fkey",
      columns: [t.origin],
      foreignColumns: [peerHistory.peerInstanceId],
    }).onDelete("cascade"),
  ],
);

/**
 * What the federation service was last started with, one row, for a setup
 * export to keep: the actor it serves and its peers with their pins and what is
 * exchanged with them. The deployment decides both; nothing reads them from here
 * but the export, and none of it is secret.
 */
export const federationSettings = conditionsSchema.table(
  "federation_settings",
  {
    id: smallint("id").primaryKey().default(1),
    actor: jsonb("actor").notNull(),
    peers: jsonb("peers").notNull(),
    notedAt: tstz("noted_at").notNull().defaultNow(),
  },
  (t) => [check("federation_settings_id_check", sql`${t.id} = 1`)],
);

/** One UTC day's response bodies across all publishers on this database.
 * Control messages are counted even when delivery has to wait. */
export const federationEgress = conditionsSchema.table(
  "federation_egress",
  {
    id: smallint("id").primaryKey().default(1),
    day: tstz("day").notNull(),
    bytes: bigint("bytes", { mode: "bigint" }).notNull(),
  },
  (t) => [
    check("federation_egress_id_check", sql`${t.id} = 1`),
    check("federation_egress_bytes_check", sql`${t.bytes} >= 0`),
  ],
);

/** What a received grant is at. Only a `current` one shows anything. */
export const PEER_GRANT_STATES = ["pending", "current", "closed"] as const;
export type PeerGrantState = (typeof PEER_GRANT_STATES)[number];

/**
 * A grant this instance holds of a peer, and how far it has read under it.
 * `pending` until a walk of everything has finished, so a part of a source is
 * never shown as all of it. `baseline` numbers the walks of everything: a
 * member of an earlier one is not shown, and is deleted in batches.
 *
 * `base_version` is the source version the last finished walk covers and
 * `base` the publisher's own note of it. `walk` is the walk under way.
 * `polled_at` is the publisher's last poll of the source, taken over only from
 * an answer the base covers; `readings_until`, `offers_until` and
 * `records_until` are how long the source's polls carry its readings, its offers
 * and anything else, by the publisher's word. An earlier end applies whatever
 * the answer covers.
 *
 * There is one row for what one peer is asked for of one source, open or
 * closed: asking again after a grant ended goes on in the same row.
 */
export const peerGrant = conditionsSchema.table(
  "peer_grant",
  {
    ref: bigint("ref", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    origin: text("origin").notNull(),
    sourceId: text("source_id").notNull(),
    selection: jsonb("selection").notNull(),
    selectionHash: text("selection_hash").notNull(),
    grantId: uuid("grant_id").notNull(),
    generation: integer("generation").notNull(),
    epoch: uuid("epoch").notNull(),
    /** The grant as the publisher signed it. */
    terms: jsonb("terms").notNull(),
    /** The choice of origin the grant was taken under (`source_authority`); 0 for the crowd's. */
    authorityGeneration: bigint("authority_generation", { mode: "number" }).notNull(),
    state: text("state").$type<PeerGrantState>().notNull().default("pending"),
    /** Why it is not current. */
    reason: text("reason"),
    baseline: integer("baseline").notNull().default(1),
    base: text("base"),
    baseVersion: bigint("base_version", { mode: "number" }),
    baseAt: tstz("base_at"),
    boundaryAt: tstz("boundary_at"),
    walk: jsonb("walk"),
    /** The latest version anything was received at: past the base's after a push, or a page read after its walk began. */
    receivedVersion: bigint("received_version", { mode: "number" }).notNull().default(0),
    /** Positions the publisher extended whose records are not held, by class, asked for by name until it answered for each. */
    missing: jsonb("missing").$type<Record<string, number[]>>().notNull().default(sql`'{}'::jsonb`),
    /** Places marked `omitted`: what stands at the publisher and is missing here. A switch of origin waits for none. */
    refused: integer("refused").notNull().default(0),
    polledAt: tstz("polled_at"),
    pollStartedAt: tstz("poll_started_at"),
    cadenceSec: integer("cadence_sec").notNull().default(0),
    readingsUntil: tstz("readings_until"),
    offersUntil: tstz("offers_until"),
    recordsUntil: tstz("records_until"),
    expiresAt: tstz("expires_at").notNull(),
    /** Retained events and gaps belong to one compatible projection. */
    historyRevision: bigint("history_revision", { mode: "number" }).notNull().default(1),
    /** An unidentified erasure invalidates only bodies that can name a parent. */
    dependencyRevision: bigint("dependency_revision", { mode: "number" }).notNull().default(1),
    /** End markers survive changes to retention alone. */
    markRevision: bigint("mark_revision", { mode: "number" }).notNull().default(1),
    /** The last event read, and the last control applied. */
    eventVersion: bigint("event_version", { mode: "number" }),
    eventOrdinal: integer("event_ordinal"),
    controlVersion: bigint("control_version", { mode: "number" }),
    controlOrdinal: integer("control_ordinal"),
    /** Null until retained history is checked again. True until the final advertised page commits. */
    controlsPending: boolean("controls_pending").default(false),
    /** Fences data and older control requests even after the backlog drains. */
    controlRevision: bigint("control_revision", { mode: "number" }).notNull().default(0),
    walkedAt: tstz("walked_at"),
    /**
     * Until when anything of the grant is shown without another word of its
     * publisher: an hour after it last answered a check and told of every
     * erasure by then. What was denied or erased while the two were apart is
     * hidden by then at the latest, whichever process is down.
     */
    shownUntil: tstz("shown_until").notNull(),
    createdAt: tstz("created_at").notNull().defaultNow(),
    closedAt: tstz("closed_at"),
  },
  (t) => [
    unique("peer_grant_origin_source_id_selection_hash_key").on(
      t.origin,
      t.sourceId,
      t.selectionHash,
    ),
    index("peer_grant_source_id_idx").on(t.sourceId),
    check("peer_grant_state_check", sql.raw(enumCheckSql("state", PEER_GRANT_STATES))),
    check("peer_grant_closed_check", sql`(${t.state} = 'closed') = (${t.closedAt} IS NOT NULL)`),
    check(
      "peer_grant_current_check",
      sql`${t.state} <> 'current' OR (${t.base} IS NOT NULL AND ${t.baseVersion} IS NOT NULL)`,
    ),
    check("peer_grant_event_check", sql`(${t.eventVersion} IS NULL) = (${t.eventOrdinal} IS NULL)`),
    check(
      "peer_grant_control_check",
      sql`(${t.controlVersion} IS NULL) = (${t.controlOrdinal} IS NULL)`,
    ),
  ],
);

/**
 * What stands in each grant: a record or reading stored once, however many
 * grants of the peer it is in. `item` is the `ref` of the `peer_record` or
 * `peer_series` row, `position` the publisher's place for it, which its ends,
 * renewals and erasures name. Each membership carries its own deadline,
 * including a reading's validity limit. Renewals never rewrite a body.
 */
export const peerMember = conditionsSchema.table(
  "peer_member",
  {
    grantRef: bigint("grant_ref", { mode: "number" }).notNull(),
    item: bigint("item", { mode: "number" }).notNull(),
    position: bigint("position", { mode: "number" }).notNull(),
    /** The version received by this grant, for ordering pushes and interval differences. */
    bodyVersion: bigint("body_version", { mode: "number" }).notNull(),
    /** The matching physical version, null after another grant replaces the body. */
    sharedVersion: bigint("shared_version", { mode: "number" }),
    renewedVersion: bigint("renewed_version", { mode: "number" }),
    expiresAt: tstz("expires_at"),
    /** A stated end survives a key renewal. Only earlier expiries need another poll. */
    endsAt: tstz("ends_at"),
    baseline: integer("baseline").notNull(),
    class: text("class").notNull(),
  },
  (t) => [
    primaryKey({ name: "peer_member_pkey", columns: [t.grantRef, t.class, t.item] }),
    uniqueIndex("peer_member_grant_ref_class_position_key").on(t.grantRef, t.class, t.position),
    index("peer_member_class_item_idx").on(t.class, t.item),
    index("peer_member_deadline_idx")
      .on(t.grantRef, t.baseline, t.expiresAt)
      .where(sql`${t.sharedVersion} IS NOT NULL AND ${t.expiresAt} IS NOT NULL
        AND (${t.endsAt} IS NULL OR ${t.expiresAt} < ${t.endsAt})`),
    check("peer_member_class_check", sql.raw(enumCheckSql("class", RECORD_CLASSES))),
  ],
);

/**
 * The latest version at which a place of a grant is known to hold nothing of
 * it: its record ended, left the grant or was erased by then. Whatever says
 * otherwise and is no newer came late. Kept until a finished walk covers the
 * version, which says by itself what stands.
 *
 * Or a record stands there and cannot be had (`omitted`): this instance does not
 * run its schema or cannot keep it, or no page can carry it. Every later word of
 * the place replaces the mark, and until then nobody asks for it again.
 */
export const peerMark = conditionsSchema.table(
  "peer_mark",
  {
    grantRef: bigint("grant_ref", { mode: "number" }).notNull(),
    markRevision: bigint("mark_revision", { mode: "number" }).notNull().default(1),
    position: bigint("position", { mode: "number" }).notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    omitted: boolean("omitted").notNull().default(false),
    class: text("class").notNull(),
  },
  (t) => [
    primaryKey({
      name: "peer_mark_pkey",
      columns: [t.grantRef, t.markRevision, t.class, t.position],
    }),
    foreignKey({
      name: "peer_mark_grant_ref_fkey",
      columns: [t.grantRef],
      foreignColumns: [peerGrant.ref],
    }).onDelete("cascade"),
    check("peer_mark_class_check", sql.raw(enumCheckSql("class", RECORD_CLASSES))),
  ],
);

const receivedColumns = () => ({
  /** The peer the record is from, which is the instance that sealed it. */
  origin: text("origin").notNull(),
  sourceId: text("source_id").notNull(),
  /** The form the publisher sends records in; two forms of one record are two rows. */
  projection: text("projection").notNull(),
});

/**
 * The situations, features and offers received from peers, each as its
 * publisher sent it. They are no source's records here: nothing that writes,
 * fuses, links, learns from, archives or publishes this instance's records
 * reads them. Read them through `conditions.peer_situations(at)` and its
 * siblings, which apply the grant, the choice of origin and the deadline.
 */
export const peerRecord = conditionsSchema.table(
  "peer_record",
  {
    ref: bigint("ref", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    class: text("class").notNull(),
    ...receivedColumns(),
    recordId: text("record_id").notNull(),
    epoch: uuid("epoch").notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    digest: text("digest").notNull(),
    receivedAt: tstz("received_at").notNull(),
    expiresAt: tstz("expires_at"),
    kind: text("kind").notNull(),
    type: text("type"),
    subtype: text("subtype"),
    domain: text("domain").notNull(),
    recordOrigin: text("record_origin").notNull(),
    /** What an offer is about. */
    subjectId: text("subject_id"),
    geom: geometry("geom"),
    /** The record's place with those of its effects, where they reach further. */
    reach: geometry("reach"),
    record: jsonb("record").notNull(),
  },
  (t) => [
    unique("peer_record_origin_source_id_projection_class_record_id_key").on(
      t.origin,
      t.sourceId,
      t.projection,
      t.class,
      t.recordId,
    ),
    index("peer_record_origin_ref_idx").on(t.origin, t.ref),
    index("peer_record_origin_record_id_idx").on(t.origin, t.recordId),
    index("peer_record_class_record_id_idx").on(t.class, t.recordId),
    index("peer_record_reach_idx").using("gist", t.reach),
    index("peer_record_subject_id_idx").on(t.subjectId).where(sql`${t.subjectId} IS NOT NULL`),
    check("peer_record_class_check", sql.raw("class IN ('situation', 'feature', 'offer')")),
  ],
);

/**
 * What the readings of one received series share: the subject, where it is and
 * who is credited. The values that change with every poll are in
 * `peer_reading`, so a new value rewrites none of this.
 */
export const peerSeries = conditionsSchema.table(
  "peer_series",
  {
    ref: bigint("ref", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
    ...receivedColumns(),
    subjectKey: text("subject_key").notNull(),
    property: text("property").notNull(),
    qualifierKey: text("qualifier_key").notNull().default(""),
    subjectKind: text("subject_kind").notNull(),
    featureId: text("feature_id"),
    componentKey: text("component_key"),
    /** A state that stands while its source is polled, stating no end of its own. */
    polledState: boolean("polled_state").notNull(),
    templateHash: text("template_hash").notNull(),
    geom: geometry("geom"),
    template: jsonb("template").notNull(),
  },
  (t) => [
    unique("peer_series_key").on(
      t.origin,
      t.sourceId,
      t.projection,
      t.subjectKey,
      t.property,
      t.qualifierKey,
    ),
    index("peer_series_origin_ref_idx").on(t.origin, t.ref),
    index("peer_series_geom_idx").using("gist", t.geom),
    index("peer_series_feature_id_component_key_idx").on(t.featureId, t.componentKey),
    index("peer_series_property_idx").on(t.property),
  ],
);

/** The reading in effect of each received series. A peer's reading has no history here. */
export const peerReading = conditionsSchema.table(
  "peer_reading",
  {
    series: bigint("series", { mode: "number" }).primaryKey(),
    version: bigint("version", { mode: "number" }).notNull(),
    effectiveFrom: tstz("effective_from").notNull(),
    fetchedAt: tstz("fetched_at").notNull(),
    receivedAt: tstz("received_at").notNull(),
    validUntil: tstz("valid_until"),
    expiresAt: tstz("expires_at"),
    valueNum: doublePrecision("value_num"),
    epoch: uuid("epoch").notNull(),
    digest: text("digest").notNull(),
    reading: jsonb("reading").notNull(),
  },
  (t) => [
    foreignKey({
      name: "peer_reading_series_fkey",
      columns: [t.series],
      foreignColumns: [peerSeries.ref],
    }).onDelete("cascade"),
  ],
);

/**
 * The ordered events received under a grant. They say what happened, never
 * what holds: no reader of the present looks here, and none of them changes
 * what is shown.
 */
export const peerEvent = conditionsSchema.table(
  "peer_event",
  {
    grantRef: bigint("grant_ref", { mode: "number" }).notNull(),
    historyRevision: bigint("history_revision", { mode: "number" }).notNull().default(1),
    /** Zero for independent events, including cancellations. */
    dependencyRevision: bigint("dependency_revision", { mode: "number" }).notNull().default(0),
    epoch: uuid("epoch").notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    ordinal: integer("ordinal").notNull(),
    /** The record's place among its publisher's rows of the class, which its erasure names. */
    position: bigint("position", { mode: "number" }).notNull(),
    operation: text("operation").notNull(),
    class: text("class").notNull(),
    recordId: text("record_id").notNull(),
    revision: integer("revision").notNull(),
    journalledAt: tstz("journalled_at").notNull(),
    receivedAt: tstz("received_at").notNull(),
    reason: text("reason"),
    record: jsonb("record"),
  },
  (t) => [
    primaryKey({
      name: "peer_event_pkey",
      columns: [t.grantRef, t.historyRevision, t.dependencyRevision, t.epoch, t.version, t.ordinal],
    }),
    foreignKey({
      name: "peer_event_grant_ref_fkey",
      columns: [t.grantRef],
      foreignColumns: [peerGrant.ref],
    }).onDelete("cascade"),
    index("peer_event_class_record_id_idx").on(t.class, t.recordId),
    index("peer_event_grant_ref_epoch_class_position_record_id_idx").on(
      t.grantRef,
      t.epoch,
      t.class,
      t.position,
      t.recordId,
    ),
    index("peer_event_journalled_at_idx").on(t.journalledAt),
    check(
      "peer_event_operation_check",
      sql`${t.operation} IN ('create', 'update', 'exit', 'delete')`,
    ),
    check(
      "peer_event_shape_check",
      sql`(${t.operation} IN ('create', 'update')) = (${t.record} IS NOT NULL)
        AND (${t.operation} = 'delete') = (${t.reason} IS NOT NULL)`,
    ),
    check(
      "peer_event_reason_check",
      sql.raw(`reason IS NULL OR ${enumCheckSql("reason", TOMBSTONE_REASONS)}`),
    ),
  ],
);

/**
 * The stretches of a grant's events its publisher said it cannot give, and as
 * `refused` the single events this instance did not keep. One refused for its
 * reference to an erased record is asked for again, and is a gap until then.
 */
export const peerEventGap = conditionsSchema.table(
  "peer_event_gap",
  {
    grantRef: bigint("grant_ref", { mode: "number" }).notNull(),
    historyRevision: bigint("history_revision", { mode: "number" }).notNull().default(1),
    epoch: uuid("epoch").notNull(),
    afterVersion: bigint("after_version", { mode: "number" }).notNull(),
    afterOrdinal: integer("after_ordinal").notNull(),
    throughVersion: bigint("through_version", { mode: "number" }).notNull(),
    throughOrdinal: integer("through_ordinal").notNull(),
    reason: text("reason").notNull(),
    /** The class concerned; '' for all of them. */
    class: text("class").notNull().default(""),
    notedAt: tstz("noted_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "peer_event_gap_pkey",
      columns: [
        t.grantRef,
        t.historyRevision,
        t.epoch,
        t.afterVersion,
        t.afterOrdinal,
        t.reason,
        t.class,
      ],
    }),
    foreignKey({
      name: "peer_event_gap_grant_ref_fkey",
      columns: [t.grantRef],
      foreignColumns: [peerGrant.ref],
    }).onDelete("cascade"),
  ],
);
