import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { type AskedEndpoint, askedFrom, requestsIn } from "./pipeline/poll-schedule.js";

/** One endpoint of a feed in `GET /feeds/status`, as its account has it. All times are ISO 8601. */
export interface EndpointStatus {
  endpoint: string;
  /**
   * When all it says of the source was last accepted. One that gives the changes of a
   * live list has none of its own: the list is accepted with it.
   */
  acceptedAt?: string;
  /** Until when what was accepted of it stands, unless it is renewed: the first part to end. */
  standsUntil?: string;
  /** From when it may be asked again; an instant in the past says that it is due. */
  nextRequestAt?: string;
}

/** Reads the account of every endpoint of `feeds` that was ever admitted, by feed. */
export async function readEndpointStatus(
  sql: postgres.Sql,
  feeds: readonly CatalogFeed[],
): Promise<Map<string, EndpointStatus[]>> {
  const rows = await sql<
    (AskedEndpoint & { source: string; accepted: Date | null; until: Date | null })[]
  >`
    SELECT source_id AS source, role, request, requested_at, answer_attempt, failures,
           accepted_at AS accepted,
           LEAST(NULLIF(readings_until, 'epoch'), NULLIF(offers_until, 'epoch'),
                 NULLIF(records_until, 'epoch')) AS until
      FROM conditions.source_endpoint ORDER BY source_id, role`;
  const byFeed = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) byFeed.set(row.source, [...(byFeed.get(row.source) ?? []), row]);
  const now = Date.now();
  return new Map(
    feeds.flatMap((feed) => {
      const own = byFeed.get(feed.id);
      if (!own) return [];
      const next = askedFrom(feed, requestsIn(feed, own, now), "answers");
      const lines = own.map(({ role, accepted, until }): EndpointStatus => {
        const at = next[role];
        return {
          endpoint: role,
          ...(accepted ? { acceptedAt: accepted.toISOString() } : {}),
          ...(until ? { standsUntil: until.toISOString() } : {}),
          ...(at ? { nextRequestAt: new Date(at).toISOString() } : {}),
        };
      });
      return [[feed.id, lines] as const];
    }),
  );
}
