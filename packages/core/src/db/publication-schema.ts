import { enumCheckSql } from "@openconditions/model";
import { sql } from "drizzle-orm";
import { bigint, boolean, check, jsonb, primaryKey, text, uuid } from "drizzle-orm/pg-core";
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
    /** Events up to this version may be gone from the journal. */
    eventFloor: bigint("event_floor", { mode: "number" }).notNull().default(0),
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

/**
 * What one accepted poll can say about a source as a whole: every live record
 * of a class, every polled state (a change-only reading) or every transient
 * reading. A measurement is dated by its own time and never confirmed.
 */
export const CONFIRMED_SCOPES = ["situation", "feature", "offer", "state", "transient"] as const;
export type ConfirmedScope = (typeof CONFIRMED_SCOPES)[number];

/**
 * The last accepted poll that stated everything a source has in a scope, and
 * the source's version that poll left. What the source had in the scope at
 * that version still stood at `polled_at`, though its rows were not written
 * again. A poll that covered a scope in part confirms nothing in it.
 */
export const sourceConfirmation = conditionsSchema.table(
  "source_confirmation",
  {
    sourceId: text("source_id").notNull(),
    scope: text("scope").$type<ConfirmedScope>().notNull(),
    version: bigint("version", { mode: "number" }).notNull(),
    polledAt: tstz("polled_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "source_confirmation_pkey", columns: [t.sourceId, t.scope] }),
    check("source_confirmation_scope_check", sql.raw(enumCheckSql("scope", CONFIRMED_SCOPES))),
  ],
);

/**
 * The record classes whose changes this instance journals, as the operator
 * configured them (`OPENCONDITIONS_EVENT_CLASSES`). Read by every publishing
 * transaction; no subscription changes it.
 */
export const eventPublication = conditionsSchema.table(
  "event_publication",
  { recordClass: text("record_class").primaryKey() },
  () => [
    check(
      "event_publication_record_class_check",
      sql.raw(enumCheckSql("record_class", REVISIONED_CLASSES)),
    ),
  ],
);
