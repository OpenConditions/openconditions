import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { slotOf } from "../domains.js";
import { PARTS } from "../pipeline/part-evidence.js";
import { requestsKnown } from "../pipeline/poll-schedule.js";
import { endpointsOf, vouchingRoles } from "../pipeline/roles.js";
import {
  createRoleState,
  dataRoles,
  liveRoles,
  nextRequests,
  tickAllowanceMs,
} from "../pipeline/run-types.js";
import type { InputWait, IntervalCoverage, Prepared, Preview } from "./preview.js";

/**
 * What a feed waits for when another process takes it over: the answers stay with the one
 * before, and each endpoint asked lately is asked again within the hour ({@link nextRequests}).
 */
export async function withTakeovers(
  sql: postgres.Sql,
  { selection }: Prepared,
  preview: Preview,
): Promise<Preview> {
  const moved = preview.feeds.flatMap(({ id, actions, state }) => {
    const feed = selection.reviewable.get(id)?.feed;
    return feed && state === "approved" && actions.includes("assign") ? [feed] : [];
  });
  if (moved.length === 0) return preview;
  const waits = new Map<string, InputWait[]>();
  await sql.begin("read only", async (tx) => {
    for (const feed of moved) {
      const now = Date.now();
      const known = await requestsKnown(tx, feed, now);
      const next = Object.entries(nextRequests(feed, createRoleState(), known))
        .filter(([, at]) => at > now)
        .sort(([, a], [, b]) => a - b)
        .map(([endpoint, at]) => ({ endpoint, requestFrom: new Date(at).toISOString() }));
      if (next.length > 0) waits.set(feed.id, next);
    }
  });
  return {
    ...preview,
    feeds: preview.feeds.map((feed) => {
      const next = waits.get(feed.id);
      return next ? { ...feed, waits: next } : feed;
    }),
  };
}

/** The endpoints each part of a feed rests on, those that can stand in for one another together. */
function inputsOf(feed: CatalogFeed): [IntervalCoverage["part"], Map<string, string[]>][] {
  const { kind, produces, roles } = slotOf(feed);
  const endpoints = Object.entries(endpointsOf(feed));
  const live = liveRoles(feed).length > 0;
  return PARTS.flatMap((part) => {
    const vouching = vouchingRoles(feed, part);
    // Only what the feed has: readings, and prices that do not just come with its records.
    const has =
      part === "readings"
        ? live || kind === "measurements" || (produces?.properties.length ?? 0) > 0
        : part === "records" || vouching.some((role) => roles[role]?.offers === true);
    if (!has || vouching.length === 0) return [];
    // A feed that keeps nothing must wait for the whole poll. Otherwise a whole live list
    // and its complete catch-up are two ways to renew one deadline, and the rest must each answer.
    const groups =
      feed.rawRetention === "none"
        ? dataRoles(feed).map((role): [string, string[]] => [role, [role]])
        : vouching.map((role): [string, string[]] => [
            role,
            [role, ...endpoints.flatMap(([name, { base }]) => (base === role ? [name] : []))],
          ]);
    return [[part, new Map(groups)]];
  });
}

/**
 * One snapshot of the deadlines used by queries and the requests used by admission.
 * These observations inform a preview only. Another poll must not invalidate an
 * approval or stretch the lifetime of anything a previous poll supplied.
 */
export async function withIntervalCoverage(
  sql: postgres.Sql,
  { selection }: Prepared,
  preview: Preview,
): Promise<Preview> {
  const feeds = preview.feeds.flatMap(({ id, interval }) => {
    const feed = selection.reviewable.get(id)?.feed;
    return interval && feed && feed.accessMode !== "on_demand" ? [feed] : [];
  });
  if (!feeds.length) return preview;
  const byFeed = new Map<string, IntervalCoverage[]>();
  await sql.begin("isolation level repeatable read read only", async (tx) => {
    const [clock] = await tx<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    const now = clock?.now.getTime() ?? Date.now();
    const rows = await tx<
      (Record<`${IntervalCoverage["part"]}_until`, Date> & { source: string })[]
    >`
      SELECT source, readings_until, offers_until, records_until FROM conditions.source_evidence
       WHERE source = ANY(${feeds.map(({ id }) => id)}::text[])`;
    const standing = new Map(rows.map((row) => [row.source, row]));
    for (const feed of feeds) {
      const known = await requestsKnown(tx, feed, now);
      // The process that polls the feed has its answers, as far as anybody can tell here.
      const held = createRoleState();
      Object.assign(held.lastFetchedAt, known.requested);
      const next = nextRequests(feed, held, known);
      const coverage = inputsOf(feed).map(([part, groups]): IntervalCoverage => {
        const requests = [...groups].map(([endpoint, roles]) => {
          const each = roles.map((role) => next[role]);
          return {
            endpoint,
            at: each.includes(undefined) ? undefined : Math.min(...(each as number[])),
          };
        });
        const last = requests.reduce((a, b) =>
          a.at === undefined || (b.at !== undefined && b.at <= a.at) ? a : b,
        );
        const from = last.at && Math.max(now, last.at - tickAllowanceMs(feed));
        // Nobody ever answered for a part that lapsed in 1970.
        const counted = standing.get(feed.id)?.[`${part}_until`];
        const until = counted && counted.getTime() > Date.parse("2000-01-01") ? counted : undefined;
        const ends = until?.getTime() ?? 0;
        return {
          part,
          endpoint: last.endpoint,
          ...(until ? { until: until.toISOString(), expired: ends <= now } : {}),
          ...(from ? { requestFrom: new Date(from).toISOString() } : {}),
          ...(from && ends > now && from > ends ? { gapSec: Math.ceil((from - ends) / 1000) } : {}),
        };
      });
      byFeed.set(feed.id, coverage);
    }
  });
  return {
    ...preview,
    feeds: preview.feeds.map((feed) => {
      const coverage = byFeed.get(feed.id);
      return feed.interval && coverage
        ? { ...feed, interval: { ...feed.interval, coverage } }
        : feed;
    }),
  };
}
