import type { RevisionedClass } from "@openconditions/core/server";
import type { Sql } from "./bulk.js";

/** The deadline of `conditions.source_evidence` each class stands by. */
const CARRIED = {
  situation: "records_until",
  feature: "records_until",
  offer: "offers_until",
  observation: "readings_until",
} as const satisfies Record<RevisionedClass | "observation", string>;

/**
 * Until when the source's polls so far carry what is stored of a class. Read
 * before the poll under way is accepted, it is the deadline of a stored record
 * whose new draft was rejected: the publisher says something else of it now that
 * nobody here can read, so this poll renews the source without it. It lapses
 * like the record of a source that stopped, and the next draft that can be read
 * lifts that. Undefined for a source no poll of which was accepted: nothing of
 * it lapses for want of one.
 */
export async function carriedUntil(
  tx: Sql,
  sourceId: string,
  cls: RevisionedClass | "observation",
): Promise<Date | undefined> {
  const [row] = await tx<{ until: Date | null }[]>`
    SELECT ${tx(CARRIED[cls])} AS until FROM conditions.source_evidence WHERE source = ${sourceId}`;
  return row?.until ?? undefined;
}

/** The sooner of a record's own deadline, if it has one, and another: a repeated rejection moves neither. */
export const earlierDeadline = (own: Date | null | undefined, until: Date): string =>
  (own != null && own < until ? own : until).toISOString();

/** Whether a draft is its source's word, rather than one answer kept for one reader. */
export const isBulk = (draft: Record<string, unknown>): boolean =>
  (draft["provenance"] as { accessMode?: unknown } | undefined)?.accessMode === "bulk";
