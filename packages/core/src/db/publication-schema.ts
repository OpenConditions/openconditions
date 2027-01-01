import { enumCheckSql, RECORD_CLASSES } from "@openconditions/model";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  integer,
  jsonb,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { conditionsSchema, tstz } from "./columns.js";
import { REVISIONED_CLASSES } from "./record-schema.js";

/**
 * How far each source's records have been published here: one row per source
 * that ever changed a visible row. `version` is the source's own clock. A
 * transaction that changes what a reader of the source can see takes the next
 * version once, under the source's advisory lock, and stamps every row it
 * changed with it, so within a source versions follow commits. A transaction
 * that changes nothing visible takes none. Versions of two sources do not
 * compare, and neither do two versions of one source under different `epoch`s.
 */
export const sourcePublication = conditionsSchema.table(
  "source_publication",
  {
    sourceId: text("source_id").primaryKey(),
    /** Names the database history the versions belong to; renewed when that history is replaced. */
    epoch: uuid("epoch").notNull().defaultRandom(),
    version: bigint("version", { mode: "number" }).notNull().default(0),
    /**
     * The changes since an earlier version than this can no longer be told
     * from the stored rows: a cleanup removed one that said how something
     * ended, or the source's rights changed under rows that were not
     * rewritten. A reader holding such a version compares everything.
     */
    repairFloor: bigint("repair_floor", { mode: "number" }).notNull().default(0),
    /** History before a database reset, across every class. */
    eventFloor: bigint("event_floor", { mode: "number" }).notNull().default(0),
    /** Last removed event per class, including a partially pruned version. */
    eventFloors: jsonb("event_floors")
      .$type<Record<string, { version: number; ordinal: number }>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Advances even if a class is turned off and on with no intervening write. */
    eventGeneration: bigint("event_generation", { mode: "number" }).notNull().default(0),
    /**
     * By record class, the version from which every change of the source is in
     * the journal. A class that is not captured has none.
     */
    eventsSince: jsonb("events_since")
      .$type<Record<string, number>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Whether the source was withheld from copies when the journal last reflected that in full. */
    withheld: boolean("withheld").notNull().default(false),
    /** The journal is being brought to the source's current rights: what it says is incomplete. */
    pending: boolean("pending").notNull().default(false),
  },
  (t) => [
    check(
      "source_publication_floor_check",
      sql`0 <= ${t.repairFloor} AND ${t.repairFloor} <= ${t.version}
        AND 0 <= ${t.eventFloor} AND ${t.eventFloor} <= ${t.version}`,
    ),
  ],
);

/** Stands for every source in {@link eventPublication}. */
export const EVERY_SOURCE = "*";

/**
 * The record classes whose changes this instance journals, as the operator
 * configured them (`OPENCONDITIONS_EVENT_CLASSES`): a class of one source, or of
 * all of them (`*`). Read by every publishing transaction; no subscription
 * changes it.
 */
export const eventPublication = conditionsSchema.table(
  "event_publication",
  {
    recordClass: text("record_class").notNull(),
    sourceId: text("source_id").notNull().default(EVERY_SOURCE),
  },
  (t) => [
    primaryKey({ name: "event_publication_pkey", columns: [t.recordClass, t.sourceId] }),
    check(
      "event_publication_record_class_check",
      sql.raw(enumCheckSql("record_class", REVISIONED_CLASSES)),
    ),
  ],
);

/**
 * The erasures of each source, in the order they were published: where the
 * erased record stood among the source's rows of its class, and never which
 * record it was. Whoever was given the record was given its position with it,
 * so a position tells its holder what to delete and tells nobody else a name.
 * `referred` says that another record named it, in what holds or in an event:
 * who does not know the position then has to suppose that it holds that one.
 * Kept until no grant that stood then is answered any more.
 */
export const federationErasure = conditionsSchema.table(
  "federation_erasure",
  {
    sourceId: text("source_id").notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    ordinal: integer("ordinal").notNull(),
    position: bigint("position", { mode: "number" }).notNull(),
    erasedAt: tstz("erased_at").notNull().defaultNow(),
    referred: boolean("referred").notNull(),
    recordClass: text("record_class").notNull(),
  },
  (t) => [
    primaryKey({
      name: "federation_erasure_pkey",
      columns: [t.sourceId, t.version, t.ordinal],
    }),
    check(
      "federation_erasure_record_class_check",
      sql.raw(enumCheckSql("record_class", RECORD_CLASSES)),
    ),
  ],
);
