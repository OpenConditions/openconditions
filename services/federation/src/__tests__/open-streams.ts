import { createInMemoryRateLimiter } from "@openconditions/federation";
import type postgres from "postgres";
import { JournalStreams } from "../journal-streams.js";
import { PageLane } from "../page-lane.js";

/** What the stream route shares between peers, over a journal that always has something new. */
export function openStreams(now: () => string) {
  const rateLimiter = createInMemoryRateLimiter();
  const sql = (async () => [{ txid: "99", seq: "9999" }]) as unknown as postgres.Sql;
  return {
    rateLimiter,
    streams: new JournalStreams({ sql, lane: new PageLane(2), rateLimiter, now }),
  };
}
