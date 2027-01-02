import { type OutboxRead, readOutbox } from "@openconditions/federation";
import type postgres from "postgres";

/** Inspect every page. An early gap or byte limit must not hide a later disclosure. */
export async function readWholeOutbox(sql: postgres.Sql, now: string, from = "0.0") {
  const orderedItems: OutboxRead["orderedItems"] = [];
  const withheld: OutboxRead["withheld"] = [];
  const gaps: NonNullable<OutboxRead["gap"]>[] = [];
  let after = from;
  for (;;) {
    const page = await readOutbox(sql, { limit: 500, now, after });
    orderedItems.push(...page.orderedItems);
    withheld.push(...page.withheld);
    if (page.gap) gaps.push(page.gap);
    if (!page.next) return { orderedItems, withheld, gaps, end: page.highWaterMark };
    if (page.highWaterMark === after) throw new Error("outbox did not advance");
    after = page.highWaterMark;
  }
}
