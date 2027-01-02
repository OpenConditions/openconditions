import { coreLog, standingErasures } from "@openconditions/core/server";
import {
  type CatalogFeed,
  NO_CREDENTIALS,
  resolveEndpointUrls,
} from "@openconditions/ingest-framework";
import { sourceRecordId } from "@openconditions/model";
import {
  FINTRAFFIC_FREE_FLOW,
  FINTRAFFIC_SENSOR_CONSTANTS_URL,
  FINTRAFFIC_STATIONS,
} from "@openconditions/roads/descriptor";
import { holdDerivation } from "@openconditions/storage";
import type postgres from "postgres";
import { assertPermitted } from "../acquisition/permit.js";
import type { JobWork } from "../authority/auxiliary.js";
import { WorkSuperseded } from "../authority/permit.js";
import { NoRoom } from "../capacity/guard.js";
import { runAuxiliary } from "../importers/auxiliary.js";
import { importers as sharedImporters } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";

type Sql = postgres.Sql;

export interface FintrafficNativeDeps extends Pick<JobWork, "fetch" | "commit"> {
  now: () => Date;
  /** Hard cap on per-station constants requests per run (rate-limit courtesy). */
  batchCap: number;
  /** Read the registry and the constants; the service's own by default. */
  importers?: ImporterRunner;
}

/**
 * The subject key of a Fintraffic per-direction site (`<station>-<dir>`):
 * its `traffic.speed` series, which the flow parser writes under the site
 * feature `oc:feature:<feed>:<station>-<dir>`.
 */
const siteKeyOf = (feedId: string, site: string) =>
  `feature:${sourceRecordId("feature", feedId, site)}`;

/**
 * Derives a station id from a stored native baseline's subject key, mirroring
 * the exact format the writer below produces: strip the site prefix, then the
 * trailing `-${dir}` direction suffix.
 */
function stationIdFromSubjectKey(subjectKey: string, feedId: string): string {
  const prefix = siteKeyOf(feedId, "");
  const unprefixed = subjectKey.startsWith(prefix) ? subjectKey.slice(prefix.length) : subjectKey;
  return unprefixed.replace(/-\d+$/, "");
}

/**
 * Orders `stationIds` so the next batch covers all stations over successive
 * runs rather than always refreshing the same registry-order prefix:
 * stations with no native baseline yet sort first (new coverage), then
 * stations that already have one, oldest `computed_at` first (seasonal
 * refresh). Ties keep the original registry order (stable sort).
 */
function orderStationsByPriority(
  stationIds: string[],
  oldestComputedAt: Map<string, Date>,
): string[] {
  return stationIds
    .map((id, idx) => ({ id, idx }))
    .sort((a, b) => {
      const ageA = oldestComputedAt.get(a.id);
      const ageB = oldestComputedAt.get(b.id);
      if (!ageA !== !ageB) return ageA ? 1 : -1;
      if (ageA && ageB) {
        const diff = ageA.getTime() - ageB.getTime();
        if (diff !== 0) return diff;
      }
      return a.idx - b.idx;
    })
    .map((x) => x.id);
}

/**
 * Reads existing native baselines for this feed and reduces them to the
 * oldest `computed_at` per station (a station may hold up to 2 rows, one per
 * direction). Can throw — the caller wraps this in a try/catch and falls
 * back to plain registry order on failure rather than aborting the run.
 */
async function loadStationPriority(sql: Sql, feedId: string): Promise<Map<string, Date>> {
  const rows = await sql<{ subject_key: string; computed_at: Date }[]>`
    SELECT subject_key, computed_at FROM conditions.sensor_baseline
    WHERE source = ${feedId} AND method = 'native'`;
  const oldest = new Map<string, Date>();
  for (const row of rows) {
    const stationId = stationIdFromSubjectKey(row.subject_key, feedId);
    const current = oldest.get(stationId);
    if (!current || row.computed_at < current) oldest.set(stationId, row.computed_at);
  }
  return oldest;
}

/**
 * Low-frequency native-baseline refresh: reads a Fintraffic feed's station
 * registry, then for a bounded batch of stations fetches per-station
 * sensor-constants, has the feed's importer read both, and upserts the seasonal VVAPAAS free-flow speed as a
 * native, per-site overall (dow=-1, tod=-1) baseline, keyed by the subject
 * key of the flow parser's per-direction site (`<station>-<dir>`) so
 * `loadBaselineMap` joins them at ingest time. The batch is prioritized
 * (stations with no native baseline first, then oldest-refreshed first) so
 * successive nightly runs cover the whole registry instead of always
 * refreshing the same prefix; a failure computing that priority falls back
 * to plain registry order. Both the registry fetch and the per-station
 * constants fetches carry the feed's `requestHeaders` (Fintraffic's
 * `Digitraffic-User` header). Bounded (batchCap), egress-guarded (the
 * caller supplies a guarded fetch), and tolerant of failure at every level but
 * the end of its own authority:
 * a bad station list or a single failing station never throws, leaving
 * prior baselines intact and letting the rest of the batch proceed.
 */
export async function updateFintrafficNativeBaselines(
  sql: Sql,
  feed: CatalogFeed,
  deps: FintrafficNativeDeps,
): Promise<{ updated: number }> {
  assertPermitted(feed);
  // The station list is the feed's `sites` endpoint; its headers (Digitraffic's
  // user header) go on every request to the same API.
  const sites = feed.endpoints["sites"];
  const regUrl = sites ? resolveEndpointUrls(feed, "sites", NO_CREDENTIALS)[0] : undefined;
  if (!regUrl) return { updated: 0 };
  const headers = sites?.headers;
  const importers = deps.importers ?? sharedImporters();

  let stationIds: string[];
  try {
    const res = await deps.fetch(regUrl, { headers });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    const body = Buffer.from(await res.arrayBuffer());
    const stations = await runAuxiliary(importers, FINTRAFFIC_STATIONS, { body });
    stationIds = stations.map(({ station }) => station);
  } catch (err) {
    coreLog.warn(`[ingest] fintraffic native: station list failed:`, err);
    return { updated: 0 };
  }

  let orderedStationIds = stationIds;
  try {
    const oldestComputedAt = await loadStationPriority(sql, feed.id);
    orderedStationIds = orderStationsByPriority(stationIds, oldestComputedAt);
  } catch (err) {
    coreLog.warn(
      `[ingest] fintraffic native: priority lookup failed, falling back to registry order:`,
      err,
    );
  }

  const on = deps.now();
  let updated = 0;
  for (const stationId of orderedStationIds.slice(0, deps.batchCap)) {
    try {
      const res = await deps.fetch(
        FINTRAFFIC_SENSOR_CONSTANTS_URL.replace("{station}", stationId),
        {
          headers,
        },
      );
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        continue;
      }
      const directions = await runAuxiliary(importers, FINTRAFFIC_FREE_FLOW, {
        body: Buffer.from(await res.arrayBuffer()),
        arguments: { on: on.toISOString() },
      });
      for (const { direction, freeFlowKph } of directions) {
        const site = siteKeyOf(feed.id, `${stationId}-${direction}`);
        await deps.commit(async (tx) => {
          await holdDerivation(tx);
          if ((await standingErasures(tx)).names(site.slice("feature:".length))) return;
          await tx`
            INSERT INTO conditions.sensor_baseline
              (subject_key, source, dow_bucket, tod_bucket, free_flow_kph, method, sample_count, computed_at)
            VALUES (${site}, ${feed.id}, -1, -1, ${freeFlowKph}, 'native', 0, now())
            ON CONFLICT (subject_key, dow_bucket, tod_bucket, method)
            DO UPDATE SET free_flow_kph = EXCLUDED.free_flow_kph, computed_at = EXCLUDED.computed_at`;
          updated += 1;
        });
      }
    } catch (err) {
      if (err instanceof WorkSuperseded || err instanceof NoRoom) throw err;
      coreLog.warn(`[ingest] fintraffic native: station ${stationId} failed:`, err);
    }
  }
  return { updated };
}
