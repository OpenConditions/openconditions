import { listSituations, type SituationQuery } from "@openconditions/core";
import type postgres from "postgres";
import { AnswerTooLarge, ReadAllowance, runner } from "../query-runner.js";
import { completeReadBytes } from "./bounds.js";
import { matchedTraffDirections } from "./traff-directions.js";

const PAGE_SIZE = 5000;
const MAX_SITUATIONS = 20_000;
export const MAX_COMPLETE_FEED_BYTES = 32 * 1024 * 1024;
export class CompleteFeedTooLargeError extends Error {
  constructor(feedName: "TraFF" | "CIFS") {
    super(`${feedName} feed too large; narrow the bbox, source or time filters`);
  }
}

type CompleteQuery = Omit<SituationQuery, "scope" | "cursor" | "limit" | "ownOnly"> & { at: Date };

/**
 * Read a bounded, consistent public snapshot; never return a successful partial feed.
 * Both formats are read by navigation that routes by them, which no peer vouches
 * for what it sends, so nothing received from one is in them. They have a place
 * for what happens on roads alone: weather alerts and earthquakes stored beside
 * it would only use up what a complete feed may hold.
 */
export async function readCompletePublicSnapshot(
  sql: postgres.Sql,
  ...[feedName, query]:
    | ["TraFF", CompleteQuery]
    | ["CIFS", Omit<CompleteQuery, "simplify"> & { simplify?: never }]
): Promise<{ records: Record<string, unknown>[]; matchedDirections?: Map<string, number> }> {
  // One allowance for all its pages.
  const allowance = new ReadAllowance(completeReadBytes());
  const reading = sql.begin("isolation level repeatable read read only", async (tx) => {
    const db = runner(tx, () => allowance);
    const out: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    do {
      const read: Awaited<ReturnType<typeof listSituations>> = await listSituations(db, {
        domain: "roads",
        ...query,
        scope: "public",
        ownOnly: true,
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
  return reading.catch((err: unknown) => {
    throw err instanceof AnswerTooLarge ? new CompleteFeedTooLargeError(feedName) : err;
  });
}
