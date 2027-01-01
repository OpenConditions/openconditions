import { coreLog } from "@openconditions/core/server";
import { jcs, type Registry } from "@openconditions/model";
import { removeLeftOut } from "@openconditions/storage";
import type postgres from "postgres";
import type { AcquisitionPlan } from "../acquisition/plan.js";
import { leftOutOf, withoutComponents } from "../pipeline/narrow.js";

/** What of a process's plan says what is kept. */
type Kept = Pick<AcquisitionPlan, "approvals"> & {
  catalog: Pick<AcquisitionPlan["catalog"], "feeds">;
};

/** The approved feeds of which something is left out, whoever polls them and whether they are polled now. */
export const narrowedFeeds = ({ catalog, approvals }: Kept) =>
  catalog.feeds.filter(
    (feed) => feed.outputs !== undefined && approvals.get(feed.id)?.review != null,
  );

/** Identifies what is left out of every feed: where it is unchanged, nothing is left to remove. */
export const narrowingKey = (plan: Kept): string =>
  jcs(narrowedFeeds(plan).map(({ id, outputs }) => [id, [...(outputs ?? [])]]));

/**
 * Removes what was stored of the outputs an operator left out. It rests on the
 * committed selection alone, so it is run again at every start and finds what an
 * earlier process did not finish. Work admitted under the wider selection can
 * commit nothing any more, so nothing it removes comes back; a selection
 * widened meanwhile ends it at its next batch. One feed's failure is logged and
 * leaves the others to go on.
 */
export async function removeUnselected(
  sql: postgres.Sql,
  plan: Kept,
  deps: { registry: Registry; instanceId: string; now: () => string; signal?: AbortSignal },
): Promise<void> {
  for (const feed of narrowedFeeds(plan)) {
    const left = leftOutOf(feed);
    if (left === undefined || deps.signal?.aborted) continue;
    const { execution } = plan.approvals.get(feed.id) ?? {};
    try {
      const removed = await removeLeftOut(sql, feed.id, left, {
        ...deps,
        strip: (feature) => withoutComponents(feature, left),
        // What is kept is part of how a feed is read: the same reading, the same selection.
        stands: async (tx) => {
          const rows = await tx`
            SELECT 1 FROM conditions.source_approval
             WHERE source_id = ${feed.id} AND review IS NOT NULL AND execution = ${execution ?? null}
               FOR SHARE`;
          return rows.length > 0 && deps.signal?.aborted !== true;
        },
      });
      const parts = Object.entries(removed).filter(([, n]) => n > 0);
      if (parts.length > 0) {
        coreLog.info(
          `[ingest] ${feed.id}: removed what is not selected (${parts
            .map(([what, n]) => `${n} ${what}`)
            .join(", ")})`,
        );
      }
    } catch (err) {
      coreLog.error(`[ingest] ${feed.id}: could not remove what is not selected:`, err);
    }
  }
}
