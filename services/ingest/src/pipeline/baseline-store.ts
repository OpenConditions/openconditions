import { CONTRIBUTOR_RECEIPT_VERSION, timeZoneAt } from "@openconditions/core";
import { type Attribution, type MergedSource, publicAttributionOf } from "@openconditions/model";
import type { FlowBaseline, TypicalSiteBaseline } from "@openconditions/roads";
import { rollupRetentionDaysFromEnv } from "@openconditions/storage";
import type postgres from "postgres";
import {
  type HolidayOverrides,
  holidayCalendarFingerprint,
  isFractionalHourTimezone,
  isPublicHoliday,
  localTimeInTimezone,
  parseHolidayOverrides,
  resolveHolidayJurisdiction,
} from "./holidays/index.js";
import { TYPICAL_MIN_WINDOW_DAYS } from "./sensor-typical-baseline.js";

type Sql = postgres.Sql;

/**
 * Returns the free-flow baseline of each measurement site of a source, by the
 * subject key of its `traffic.speed` series (`feature:<featureId>`), resolved
 * from the OVERALL (dow_bucket = -1, tod_bucket = -1) row only, preferring
 * method native > derived > osm_maxspeed. The method is threaded so the
 * enrichment can name where the free-flow speed came from. A plain Map so
 * packages/roads stays DB-free.
 *
 * No per-(dow,tod)-bucket row is read, and deriveBaselines writes none: such
 * a row would be a *typical speed for that hour* (the segment profiles keep
 * those), which is not the same thing as a *free-flow* denominator. Using a
 * congested rush-hour bucket's own p85 as the free-flow
 * baseline would make recurring rush-hour congestion measure against itself
 * and misclassify as free_flow exactly when a traffic layer should show
 * congestion — this is the P0.3 fix; do not reintroduce a specific-bucket
 * preference here.
 */
export async function loadBaselineMap(
  sql: Sql,
  source: string,
): Promise<Map<string, FlowBaseline>> {
  const rows = await sql<
    {
      subject_key: string;
      free_flow_kph: number;
      method: FlowBaseline["method"];
      provenances:
        | { sourceId: string; attribution: Attribution; upstream?: MergedSource["upstream"] }[]
        | null;
    }[]
  >`
    SELECT DISTINCT ON (subject_key) subject_key, free_flow_kph, method,
      (SELECT jsonb_agg(r.provenance) FROM unnest(b.contributor_receipt_ids) ids
        JOIN conditions.contributor_receipt r ON r.id=ids AND r.version=${CONTRIBUTOR_RECEIPT_VERSION}) AS provenances
    FROM conditions.sensor_baseline b
    WHERE source = ${source} AND dow_bucket = -1 AND tod_bucket = -1
      AND (method <> 'derived' OR (lineage_complete
        AND conditions.flow_public_licenses(permission_licenses)
        AND conditions.flow_receipt_permissions(contributor_receipt_ids,lineage_complete,${CONTRIBUTOR_RECEIPT_VERSION}) IS NOT NULL
        AND contributing = ARRAY[b.source]
        AND NOT EXISTS(SELECT 1 FROM unnest(contributing) ids LEFT JOIN conditions.source s ON s.id=ids WHERE s.id IS NULL OR s.restricted)))
    ORDER BY subject_key, (CASE method WHEN 'native' THEN 0 WHEN 'derived' THEN 1 ELSE 2 END)`;
  return new Map(
    rows.map((r) => {
      const upstream =
        r.method === "derived"
          ? (r.provenances ?? []).flatMap((p) => [
              {
                source: { sourceId: p.sourceId, attribution: publicAttributionOf(p.attribution) },
                publisher:
                  p.attribution.publisher?.name ?? p.attribution.name ?? p.attribution.provider,
                license: p.attribution.license,
                ...(p.attribution.licensing ? { licensing: p.attribution.licensing } : {}),
                attribution: p.attribution.provider,
              },
              ...(p.upstream ?? []),
            ])
          : undefined;
      return [
        r.subject_key,
        {
          freeFlowKph: r.free_flow_kph,
          method: r.method,
          ...(upstream?.length
            ? { upstream: [...new Map(upstream.map((u) => [JSON.stringify(u), u])).values()] }
            : {}),
        },
      ];
    }),
  );
}

/**
 * Returns the same-source recency- and holiday-aware typical speed baseline for
 * each site of `source` at the poll instant `at`, keyed by `subject_key`.
 * Enforces the same-source + complete-lineage + public-license invariants as
 * `loadBaselineMap` and skips fractional-hour timezones fail-closed.
 */
export async function loadTypicalBaselineMap(
  sql: Sql,
  source: string,
  at: Date,
  opts?: {
    subjectKeys?: readonly string[];
    holidayOverrides?: HolidayOverrides;
    windowDays?: number;
    minWindowDays?: number;
  },
): Promise<Map<string, TypicalSiteBaseline>> {
  const windowDays = opts?.windowDays ?? rollupRetentionDaysFromEnv().hourly;
  const minWindowDays = opts?.minWindowDays ?? TYPICAL_MIN_WINDOW_DAYS;
  if (windowDays < minWindowDays) return new Map();

  const filterKeys = opts?.subjectKeys ? [...new Set(opts.subjectKeys)] : null;
  if (filterKeys !== null && filterKeys.length === 0) return new Map();

  const sites = await sql<
    {
      subject_key: string;
      lat: number;
      lng: number;
      country: string | null;
      subdivision: string | null;
      region: string | null;
    }[]
  >`
    SELECT
      l.subject_key,
      ST_Y(ST_PointOnSurface(l.geom)) AS lat,
      ST_X(ST_PointOnSurface(l.geom)) AS lng,
      src.country,
      src.subdivision,
      reg.region
    FROM conditions.observation_latest l
    JOIN conditions.source src ON src.id = l.source_id
    LEFT JOIN LATERAL (
      SELECT min(r.region) AS region
      FROM conditions.sensor_segment ss
      JOIN conditions.road_segment rs ON rs.segment_id = ss.segment_id
      JOIN conditions.osm_road r ON r.way_id = rs.way_id
      WHERE ss.subject_key = l.subject_key
    ) reg ON TRUE
    WHERE l.source_id = ${source}
      AND l.property = 'traffic.speed'
      AND l.component_key IS NULL
      AND l.geom IS NOT NULL
      AND NOT src.restricted
      ${filterKeys !== null ? sql`AND l.subject_key = ANY(${filterKeys}::text[])` : sql``}`;
  if (sites.length === 0) return new Map();

  const overrides =
    opts?.holidayOverrides ?? parseHolidayOverrides(process.env.OPENCONDITIONS_HOLIDAY_OVERRIDES);
  const fingerprint = holidayCalendarFingerprint(overrides);

  const siteTarget = new Map<string, { dow: number; hour: number; holidayAdjusted: boolean }>();
  const dows = new Set<number>();
  const hours = new Set<number>();
  for (const s of sites) {
    const tz = timeZoneAt(s.lat, s.lng);
    if (!tz || isFractionalHourTimezone(tz, at)) continue;
    const local = localTimeInTimezone(at, tz);
    if (!local) continue;
    const jurisdiction = resolveHolidayJurisdiction({
      country: s.country,
      subdivision: s.subdivision,
      source,
      region: s.region,
      overrides,
    });
    const holidayAdjusted =
      local.dow >= 1 && local.dow <= 5 && isPublicHoliday(jurisdiction, local.localDate);
    const dow = holidayAdjusted ? 0 : local.dow;
    const hour = local.hour;
    siteTarget.set(s.subject_key, { dow, hour, holidayAdjusted });
    dows.add(dow);
    hours.add(hour);
  }
  if (siteTarget.size === 0) return new Map();

  const rows = await sql<
    {
      subject_key: string;
      dow: number;
      tod_hour: number;
      speed_p50_kph: number;
      speed_p25_kph: number;
      provenances:
        | { sourceId: string; attribution: Attribution; upstream?: MergedSource["upstream"] }[]
        | null;
    }[]
  >`
    SELECT b.subject_key, b.dow, b.tod_hour, b.speed_p50_kph, b.speed_p25_kph,
      (SELECT jsonb_agg(r.provenance) FROM unnest(b.contributor_receipt_ids) ids
        JOIN conditions.contributor_receipt r ON r.id = ids AND r.version = ${CONTRIBUTOR_RECEIPT_VERSION}) AS provenances
    FROM conditions.sensor_typical_baseline b
    WHERE b.source = ${source}
      AND b.holiday_fingerprint = ${fingerprint}
      AND b.dow = ANY(${[...dows]}::smallint[])
      AND b.tod_hour = ANY(${[...hours]}::smallint[])
      AND conditions.flow_evidence_public(b.contributing, b.lineage_complete, b.permission_licenses)
      AND conditions.flow_receipt_permissions(b.contributor_receipt_ids, b.lineage_complete, ${CONTRIBUTOR_RECEIPT_VERSION}) IS NOT NULL
      AND b.contributing = ARRAY[b.source]`;

  const result = new Map<string, TypicalSiteBaseline>();
  for (const r of rows) {
    const target = siteTarget.get(r.subject_key);
    if (!target || target.dow !== r.dow || target.hour !== r.tod_hour) continue;
    const upstream = (r.provenances ?? []).flatMap((p) => [
      {
        source: { sourceId: p.sourceId, attribution: publicAttributionOf(p.attribution) },
        publisher: p.attribution.publisher?.name ?? p.attribution.name ?? p.attribution.provider,
        license: p.attribution.license,
        ...(p.attribution.licensing ? { licensing: p.attribution.licensing } : {}),
        attribution: p.attribution.provider,
      },
      ...(p.upstream ?? []),
    ]);
    const uniqueUpstream =
      upstream.length > 0
        ? [...new Map(upstream.map((u) => [JSON.stringify(u), u])).entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, v]) => v)
        : undefined;
    result.set(r.subject_key, {
      speedP50Kph: r.speed_p50_kph,
      speedP25Kph: r.speed_p25_kph,
      holidayAdjusted: target.holidayAdjusted,
      ...(uniqueUpstream?.length ? { upstream: uniqueUpstream } : {}),
    });
  }
  return result;
}
