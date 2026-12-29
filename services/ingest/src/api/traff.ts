import { listSituations, type SituationQuery } from "@openconditions/core";
import type postgres from "postgres";
import { runner } from "../query-runner.js";
import { matchedTraffDirections } from "./traff-directions.js";

const PAGE_SIZE = 5000;
const MAX_SITUATIONS = 20_000;
export const MAX_COMPLETE_FEED_BYTES = 32 * 1024 * 1024;
export class CompleteFeedTooLargeError extends Error {
  constructor(feedName: "TraFF" | "CIFS") {
    super(`${feedName} feed too large; narrow the bbox, source or time filters`);
  }
}

type CompleteQuery = Omit<SituationQuery, "scope" | "cursor" | "limit"> & { at: Date };

/** Read a bounded, consistent public snapshot; never return a successful partial feed. */
export async function readCompletePublicSnapshot(
  sql: postgres.Sql,
  ...[feedName, query]:
    | ["TraFF", CompleteQuery]
    | ["CIFS", Omit<CompleteQuery, "simplify"> & { simplify?: never }]
): Promise<{ records: Record<string, unknown>[]; matchedDirections?: Map<string, number> }> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const db = runner(tx);
    const out: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    do {
      const read: Awaited<ReturnType<typeof listSituations>> = await listSituations(db, {
        ...query,
        scope: "public",
        limit: Math.min(PAGE_SIZE, MAX_SITUATIONS - out.length),
        ...(cursor === null ? {} : { cursor }),
      });
      out.push(...read.records);
      cursor = read.next;
      if (cursor !== null && out.length >= MAX_SITUATIONS)
        throw new CompleteFeedTooLargeError(feedName);
    } while (cursor !== null);
    // Only the stored line was bound, never a simplified rendering of it.
    if (feedName === "TraFF" && query.simplify === undefined)
      return { records: out, matchedDirections: await matchedTraffDirections(tx, out) };
    return { records: out };
  });
}
