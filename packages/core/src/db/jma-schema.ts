import { sql } from "drizzle-orm";
import { bigint, check, date, jsonb, primaryKey, text } from "drizzle-orm/pg-core";
import { conditionsSchema } from "./columns.js";

/** Shared by all JMA sources and workers using one explicitly identified egress IP. */
export const jmaBudget = conditionsSchema.table(
  "jma_budget",
  {
    egress: text("egress").notNull(),
    day: date("day", { mode: "string" }).notNull(),
    used: bigint("used", { mode: "number" }).notNull().default(0),
    reserved: bigint("reserved", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    primaryKey({ name: "jma_budget_pkey", columns: [t.egress, t.day] }),
    check("jma_budget_nonnegative_check", sql`${t.used} >= 0 AND ${t.reserved} >= 0`),
  ],
);

/**
 * Durable bodies avoid repeated file downloads even when later publication
 * rolls back. Every JMA source reads them; `source_id` is the one a body was
 * last kept for, whose rights decide how long.
 */
export const jmaDownload = conditionsSchema.table("jma_download", {
  url: text("url").primaryKey(),
  sourceId: text("source_id").notNull(),
  value: jsonb("value").notNull(),
});
