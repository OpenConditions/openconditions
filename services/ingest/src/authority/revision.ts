import { coreLog, type IngestRole } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import type { InstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { executionDigest, scheduleKey } from "../acquisition/execution.js";
import type { Retirements } from "./retirements.js";

/**
 * Which of `feeds` the database no longer has `role` poll as this process reads
 * them: their approval ended, went to the other role, or covers another reading
 * or timing.
 */
async function feedsMovedOn(
  sql: postgres.Sql,
  role: IngestRole,
  feeds: readonly CatalogFeed[],
): Promise<string[]> {
  if (feeds.length === 0) return [];
  const rows = await sql<
    { source_id: string; execution: string | null; schedule: string | null }[]
  >`
    SELECT source_id, execution, schedule FROM conditions.source_approval
     WHERE review IS NOT NULL AND delegated = (${role} = 'heavy')
       AND source_id = ANY(${feeds.map((f) => f.id)}::text[])`;
  const standing = new Map(rows.map((r) => [r.source_id, r]));
  return feeds
    .filter((feed) => {
      const row = standing.get(feed.id);
      return row?.execution !== executionDigest(feed) || row.schedule !== scheduleKey(feed);
    })
    .map((feed) => feed.id);
}

export interface RevisionWatchDeps {
  sql: postgres.Sql;
  role: IngestRole;
  /** The feeds this process works for. */
  feeds: readonly CatalogFeed[];
  retirements: Retirements;
  /** What a withdrawn use leaves to clean up; run again while a later withdrawal comes in. */
  onRestricted: () => void;
  /** Says that this process acts on a revision from now on. */
  adopted: (revision: number) => void;
}

/**
 * Follows the instance's revision, which every lease renewal reads back: a
 * change made while the process runs, by an operator's command or another
 * process, takes effect here without a restart or a signal. The database refuses
 * outdated work either way; this ends it early and says so. Feeds that did not
 * change are left alone. A revision that could not be followed is followed when it
 * is told again, which each renewal does until it is adopted.
 */
export function createRevisionWatch(deps: RevisionWatchDeps): (to: InstanceRevision) => void {
  let restricted: number | undefined;
  let following: Promise<void> = Promise.resolve();
  let last: number | undefined;
  const follow = async (to: InstanceRevision) => {
    const moved = await feedsMovedOn(deps.sql, deps.role, deps.feeds);
    const retired = moved.filter((id) => deps.retirements.retire(id));
    if (retired.length > 0) {
      coreLog.warn(
        `[ingest] revision ${to.revision}: no longer polling ${retired.join(", ")}, ` +
          "whose approval, assignment or definition changed; a restart takes up what is approved now",
      );
    }
    if (restricted !== undefined && to.restrictedRevision > restricted) deps.onRestricted();
    restricted = to.restrictedRevision;
    deps.adopted(to.revision);
  };
  return (to) => {
    // One at a time and in order, so the revision said to be adopted is the last one acted on.
    if (to.revision === last) return;
    last = to.revision;
    following = following.then(() =>
      follow(to).catch((err: unknown) => {
        if (last === to.revision) last = undefined;
        coreLog.error(`[ingest] could not follow revision ${to.revision}:`, err);
      }),
    );
  };
}
