import type postgres from "postgres";
import { pollKey } from "../acquisition/execution.js";
import { slotOf } from "../domains.js";
import {
  dataRoles,
  evidenceRoles,
  liveChangesBase,
  statingRoles,
  tickAllowanceMs,
} from "../pipeline/run-types.js";
import type { IntervalCoverage, Prepared, Preview } from "./preview.js";

/**
 * One snapshot of the deadlines used by queries and the starts used by admission.
 * These observations inform a preview only. Another poll must not invalidate an
 * approval or stretch the lifetime of anything a previous poll supplied.
 */
export async function withIntervalCoverage(
  sql: postgres.Sql,
  { selection }: Prepared,
  preview: Preview,
): Promise<Preview> {
  const inputs = preview.feeds.flatMap(({ id, interval }) => {
    const feed = selection.reviewable.get(id)?.feed;
    if (!interval || !feed || feed.accessMode === "on_demand") return [];
    const roles = evidenceRoles(feed);
    const slot = slotOf(feed);
    if (
      !roles.readings.length &&
      (slot.kind === "measurements" || slot.produces?.properties.length)
    ) {
      roles.readings = statingRoles(feed);
    }
    const parts = ["readings", "offers", "records"] as const;
    return parts.flatMap((part) => {
      if (!roles[part].length) return [];
      // A feed that keeps nothing must wait for the whole poll.
      const required = feed.rawRetention === "none" ? dataRoles(feed) : roles[part];
      return required.map((role) => {
        const endpoint = feed.endpoints[role];
        if (!endpoint) throw new Error(`Missing endpoint ${id}.${role}`);
        return {
          id,
          part,
          // A whole live list and its complete catch-up are two ways
          // to renew one deadline. Unrelated roles must each answer.
          group:
            part === "readings" && feed.rawRetention !== "none"
              ? (liveChangesBase(feed, role) ?? role)
              : role,
          key: pollKey(feed, role),
          wait: endpoint.cadenceSec * 1000 - tickAllowanceMs(feed),
        };
      });
    });
  });
  if (!inputs.length) return preview;
  const rows = await sql<
    {
      id: string;
      part: IntervalCoverage["part"];
      deadline: Date | null;
      earliest: Date | null;
      checked: Date;
    }[]
  >`
    WITH alternatives AS (
      SELECT i.id, i.part, i.role_group,
        CASE WHEN count(a.opened_at) = count(*) THEN
          min(least(a.opened_at, statement_timestamp()) + i.wait_ms * interval '1 millisecond')
        END AS earliest
        FROM unnest(${inputs.map((i) => i.id)}::text[], ${inputs.map((i) => i.part)}::text[],
                    ${inputs.map((i) => i.group)}::text[], ${inputs.map((i) => i.key)}::text[],
                    ${inputs.map((i) => i.wait)}::bigint[]) AS i(id,part,role_group,key,wait_ms)
        LEFT JOIN conditions.provider_account a ON a.key = i.key
       GROUP BY i.id, i.part, i.role_group
    ), starts AS (
      SELECT id, part, CASE WHEN count(earliest) = count(*) THEN max(earliest) END AS earliest
        FROM alternatives GROUP BY id, part
    )
    SELECT s.*, statement_timestamp() AS checked,
           CASE s.part WHEN 'readings' THEN e.readings_until
                       WHEN 'offers' THEN e.offers_until ELSE e.records_until END AS deadline
      FROM starts s LEFT JOIN conditions.source_evidence e ON e.source = s.id
     ORDER BY s.id, s.part`;
  const byFeed = new Map<string, IntervalCoverage[]>();
  for (const { id, part, deadline: counted, earliest, checked } of rows) {
    // Nobody ever answered for a part that lapsed in 1970.
    const deadline = counted && counted.getTime() > Date.parse("2000-01-01") ? counted : null;
    const from = earliest && earliest < checked ? checked : earliest;
    const gap = deadline && from && deadline > checked ? from.getTime() - deadline.getTime() : 0;
    const coverage = byFeed.get(id) ?? [];
    coverage.push({
      part,
      ...(deadline ? { until: deadline.toISOString(), expired: deadline <= checked } : {}),
      ...(from ? { requestFrom: from.toISOString() } : {}),
      ...(gap > 0 ? { gapSec: Math.ceil(gap / 1000) } : {}),
    });
    byFeed.set(id, coverage);
  }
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
