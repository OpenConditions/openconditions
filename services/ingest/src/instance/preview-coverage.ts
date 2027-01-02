import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { slotOf } from "../domains.js";
import { askedFrom, requestsKnown } from "../pipeline/poll-schedule.js";
import { endpointsOf, PARTS, type Part, vouchingRoles } from "../pipeline/roles.js";
import { dataRoles, liveRoles } from "../pipeline/run-types.js";
import type { FeedPreview, PartCoverage, Prepared, Preview } from "./preview.js";

/** The endpoints each part of a feed rests on, those that can stand in for one another together. */
function inputsOf(feed: CatalogFeed): [Part, Map<string, string[]>][] {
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
 * What a change finds stored of each feed that this instance goes on with: until when each
 * part of it stands, and when the endpoint it waits for may be asked next. The answers stay
 * with the process that has them, so one that takes a feed over asks again for what was
 * asked lately, within the hour ({@link askedFrom}).
 *
 * One snapshot of the deadlines used by queries and the requests used by admission.
 * These observations inform a preview only. Another poll must not invalidate an
 * approval or stretch the lifetime of anything a previous poll supplied.
 */
export async function withCoverage(
  sql: postgres.Sql,
  { selection }: Prepared,
  preview: Preview,
): Promise<Preview> {
  const feeds = preview.feeds.flatMap(({ id, state, actions }) => {
    const feed = selection.reviewable.get(id)?.feed;
    return feed && feed.accessMode !== "on_demand" && (state === "approved" || state === "paused")
      ? [{ feed, polled: state === "approved", moves: actions.includes("assign") }]
      : [];
  });
  if (!feeds.length) return preview;
  const shown = new Map<string, Pick<FeedPreview, "coverage" | "waits">>();
  await sql.begin("isolation level repeatable read read only", async (tx) => {
    const [clock] = await tx<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    const now = clock?.now.getTime() ?? Date.now();
    const rows = await tx<(Record<`${Part}_until`, Date> & { source: string })[]>`
      SELECT source, readings_until, offers_until, records_until FROM conditions.source_evidence
       WHERE source = ANY(${feeds.map(({ feed }) => feed.id)}::text[])`;
    const standing = new Map(rows.map((row) => [row.source, row]));
    for (const { feed, polled, moves } of feeds) {
      const stands = standing.get(feed.id);
      // A feed without an account was never asked for, and nothing of it is stored.
      if (stands === undefined) continue;
      const known = await requestsKnown(tx, feed, now);
      const next = polled ? askedFrom(feed, known, moves ? "none" : "answers") : {};
      const coverage = inputsOf(feed).map(([part, groups]) =>
        coverageOf(part, groups, { next, now, until: stands[`${part}_until`] }),
      );
      const waits = Object.entries(moves ? next : {})
        .filter(([, at]) => at > now)
        .sort(([, a], [, b]) => a - b)
        .map(([endpoint, at]) => ({ endpoint, requestFrom: new Date(at).toISOString() }));
      shown.set(feed.id, {
        ...(coverage.some(({ until, requestFrom }) => until ?? requestFrom) ? { coverage } : {}),
        ...(waits.length > 0 ? { waits } : {}),
      });
    }
  });
  return { ...preview, feeds: preview.feeds.map((feed) => ({ ...feed, ...shown.get(feed.id) })) };
}

/** Until when a part of a feed stands, and when the one of its endpoints that is asked last may be. */
function coverageOf(
  part: Part,
  groups: Map<string, string[]>,
  seen: { next: Readonly<Record<string, number>>; now: number; until: Date | null },
): PartCoverage {
  const { next, now } = seen;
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
  const from = last.at && Math.max(now, last.at);
  // Nobody ever answered for a part that ended with the Unix epoch.
  const until = seen.until && seen.until.getTime() > 0 ? seen.until : undefined;
  const ends = until?.getTime() ?? 0;
  return {
    part,
    endpoint: last.endpoint,
    ...(until ? { until: until.toISOString(), expired: ends <= now } : {}),
    ...(from ? { requestFrom: new Date(from).toISOString() } : {}),
    ...(from && ends > now && from > ends ? { gapSec: Math.ceil((from - ends) / 1000) } : {}),
  };
}
