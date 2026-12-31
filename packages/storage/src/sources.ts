import { type EffectiveRights, isPublicLicense, LICENSES } from "@openconditions/ingest-framework";
import type postgres from "postgres";

/** The catalogue fields of one loaded source that SQL joins read. */
export interface SourceEntry {
  id: string;
  /** Metadata-only catalogue ancestors stay inactive for parser coverage. */
  active?: boolean;
  name?: string;
  homepage?: string;
  notice?: string;
  terms?: { notice?: string };
  domain: string;
  format: string;
  /** What the source publishes, from its domain's product list (`flow`, `events`, …). */
  product: string;
  accessMode?: "bulk" | "on_demand";
  tier: string;
  /** Upper-case ISO 3166-1 alpha-2; absent for a source of no single country. */
  country?: string;
  subdivision?: string;
  operator: string;
  license: string;
  licenseUrl?: string;
  attribution: string;
  rights?: EffectiveRights;
  /** Withheld from the public scope (from the effective rights: see `isRestricted`). */
  restricted: boolean;
  /** How often the source is polled: its smallest data-endpoint cadence. */
  cadenceSec: number;
  freshnessWindowSec: number;
  rawRetention?: string;
  extrasAllow?: readonly string[];
  extrasFederate?: boolean;
  laneNumbering?: string;
  parentSourceId?: string;
  policyIds?: readonly string[];
  selectionState?: string;
}

/**
 * Makes `conditions.source` mirror the loaded catalogue: every given source is
 * inserted or refreshed and marked active, every other row is marked inactive
 * (kept, because records still name it). One transaction, so a reader never
 * sees a half-synced catalogue. The basis a source's fusions were refreshed
 * under (`fusion_restricted`, `fusion_tier`, `fusion_licenses`) is left alone: where it no
 * longer matches, `refreshOutdatedFusions` refreshes them. So is the flag a source's
 * publication reflects (`source_publication.restricted`): `reconcileFederation` catches it up.
 * `restricted_since` is set when a source turns restricted, or is added so, kept
 * while it stays restricted, and cleared when it turns public. It is exact only because
 * this runs at boot before the scheduler starts, so no poll transaction straddles a flip.
 */
export async function syncSources(sql: postgres.Sql, sources: readonly SourceEntry[]) {
  await sql.begin((tx) => syncSourcesIn(tx, sources));
}

/** {@link syncSources} within the caller's transaction, with what it commits beside the catalogue. */
export async function syncSourcesIn(tx: postgres.TransactionSql, sources: readonly SourceEntry[]) {
  const rows = sources.map((s) => ({
    id: s.id,
    active: s.active ?? true,
    domain: s.domain,
    format: s.format,
    product: s.product,
    access_mode: s.accessMode ?? "bulk",
    tier: s.tier,
    country: s.country ?? null,
    subdivision: s.subdivision ?? null,
    operator: s.operator,
    license: s.license,
    license_url: s.licenseUrl ?? null,
    attribution: s.attribution,
    credit_name: s.name ?? null,
    credit_url: s.homepage ?? null,
    credit_notice: s.notice ?? s.terms?.notice ?? null,
    rights: s.rights ?? null,
    restricted: s.restricted,
    cadence_sec: s.cadenceSec,
    freshness_window_sec: s.freshnessWindowSec,
    raw_retention: s.rawRetention ?? null,
    extras_allow: [...(s.extrasAllow ?? [])],
    extras_federate: s.extrasFederate ?? false,
    lane_numbering: s.laneNumbering ?? null,
    parent_source_id: s.parentSourceId ?? null,
    policy_ids: s.policyIds ? [...s.policyIds] : null,
    selection_state: s.selectionState ?? null,
  }));
  // SQL tile publication uses the same current classifier as JSON egress.
  // Keep permission facts separate from mutable source/display metadata.
  const publicLicenses = LICENSES.filter((license) => isPublicLicense(license.id)).map(
    (license) => license.id,
  );
  await tx`DELETE FROM conditions.public_license_policy WHERE NOT (license = ANY(${publicLicenses}::text[]))`;
  await tx`INSERT INTO conditions.public_license_policy(license)
    SELECT unnest(${publicLicenses}::text[]) ON CONFLICT DO NOTHING`;
  if (rows.length > 0) {
    await tx`
      INSERT INTO conditions.source (
        id, domain, format, product, access_mode, tier, country, subdivision, operator,
        license, license_url, attribution, rights, restricted, restricted_since, cadence_sec,
        freshness_window_sec, raw_retention, extras_allow, extras_federate, lane_numbering,
        parent_source_id, policy_ids, selection_state, credit_name, credit_url, credit_notice, active, updated_at
      )
      SELECT r.id, r.domain, r.format, r.product, r.access_mode, r.tier, r.country,
        r.subdivision, r.operator, r.license, r.license_url, r.attribution, r.rights,
        r.restricted, CASE WHEN r.restricted THEN now() END, r.cadence_sec, r.freshness_window_sec, r.raw_retention,
        ARRAY(SELECT jsonb_array_elements_text(r.extras_allow)), r.extras_federate,
        r.lane_numbering, r.parent_source_id,
        CASE WHEN r.policy_ids IS NULL THEN NULL
             ELSE ARRAY(SELECT jsonb_array_elements_text(r.policy_ids)) END,
        r.selection_state, r.credit_name, r.credit_url, r.credit_notice, r.active, now()
      FROM jsonb_to_recordset(${tx.json(rows as never)}) AS r(
        id text, domain text, format text, product text, access_mode text, tier text,
        country text, subdivision text, operator text, license text, license_url text,
        attribution text, rights jsonb, restricted boolean, cadence_sec int, freshness_window_sec int,
        raw_retention text, extras_allow jsonb, extras_federate boolean, lane_numbering text,
        parent_source_id text, policy_ids jsonb, selection_state text, credit_name text, credit_url text, credit_notice text, active boolean
      )
      ON CONFLICT (id) DO UPDATE SET
        domain = excluded.domain, format = excluded.format, product = excluded.product,
        access_mode = excluded.access_mode, tier = excluded.tier, country = excluded.country,
        subdivision = excluded.subdivision, operator = excluded.operator,
        license = excluded.license, license_url = excluded.license_url,
        attribution = excluded.attribution, rights = excluded.rights,
        restricted = excluded.restricted,
        restricted_since = CASE WHEN NOT excluded.restricted THEN NULL
                                WHEN source.restricted THEN source.restricted_since
                                ELSE now() END,
        cadence_sec = excluded.cadence_sec,
        freshness_window_sec = excluded.freshness_window_sec,
        raw_retention = excluded.raw_retention, extras_allow = excluded.extras_allow,
        extras_federate = excluded.extras_federate, lane_numbering = excluded.lane_numbering,
        parent_source_id = excluded.parent_source_id, policy_ids = excluded.policy_ids,
        selection_state = excluded.selection_state, credit_name = excluded.credit_name,
        credit_url = excluded.credit_url, credit_notice = excluded.credit_notice, active = excluded.active, updated_at = now()`;
  }
  await tx`
    UPDATE conditions.source SET active = false, updated_at = now()
    WHERE active AND NOT (id = ANY(${rows.map((r) => r.id)}::text[]))`;
}
