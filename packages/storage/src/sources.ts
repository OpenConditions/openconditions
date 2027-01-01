import { withheldFrom } from "@openconditions/core";
import {
  type EffectiveRights,
  isPublicLicense,
  LICENSES,
  type LicenseEvidence,
  type PolicyTransition,
  type RightsDeclaration,
  transitionPolicy,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { advanceInstanceRevision, lockInstanceRevision } from "./instance-state.js";
import { applySourcePolicies, readSourceStandings, sourcesWithMaterial } from "./source-policy.js";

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
  /** The statement the rights rest on; without one no grant of them counts. */
  evidence?: LicenseEvidence | null;
  /** Every definition that names the source; without them, the entry's own rights. */
  declarations?: readonly RightsDeclaration[];
  /** Withheld from the public scope as declared (see `isRestricted`); the policy decides what is. */
  restricted: boolean;
  /** How often the source is polled: its smallest data-endpoint cadence. */
  cadenceSec: number;
  freshnessWindowSec: number;
  rawRetention?: string;
  /** False where the operator keeps no raw file of it, whatever its rights allow. */
  keepsRawFiles?: false;
  extrasAllow?: readonly string[];
  extrasFederate?: boolean;
  laneNumbering?: string;
  parentSourceId?: string;
  policyIds?: readonly string[];
  selectionState?: string;
}

/** The rights of an entry that states none: only its `restricted` flag withholds anything. */
const UNSTATED: EffectiveRights = {
  display: true,
  redistribution: true,
  derivedRedistribution: true,
  commercialUse: true,
  retention: true,
  attributionRequired: null,
  changeNotice: null,
  shareAlike: false,
};

/**
 * What the catalogue declares of a source. An entry a caller wrote itself may
 * leave out the evidence or the rights: its `restricted` flag then says whether
 * redistribution is established, where share-alike does not explain it.
 */
export function declarationsOf(entry: SourceEntry): readonly RightsDeclaration[] {
  if (entry.declarations) return entry.declarations;
  const stated = entry.rights ?? UNSTATED;
  const notice = entry.notice ?? entry.terms?.notice;
  return [
    {
      rights:
        entry.restricted && !stated.shareAlike && stated.redistribution === true
          ? { ...stated, redistribution: null }
          : stated,
      evidence: entry.evidence === undefined ? { url: "", reviewedAt: "" } : entry.evidence,
      ...(notice === undefined ? {} : { notice }),
    },
  ];
}

/**
 * Makes `conditions.source` mirror the loaded catalogue: every given source is
 * inserted or refreshed and marked active, every other row is marked inactive
 * (kept, because records still name it). One transaction, so a reader never
 * sees a half-synced catalogue. The basis a source's fusions were refreshed
 * under (`fusion_withheld`, `fusion_tier`, `fusion_licenses`) is left alone: where it no
 * longer matches, `refreshOutdatedFusions` refreshes them. So is the flag a source's
 * publication reflects (`source_publication.withheld`): `reconcileFederation` catches it up.
 * What each source's data may be used for follows `transitionPolicy`: a source
 * with material keeps the stricter policy, whatever its definition says now,
 * unless `restore` lifts what is held as the review of a retained use would.
 */
export async function syncSources(
  sql: postgres.Sql,
  sources: readonly SourceEntry[],
  { restore = false }: { restore?: boolean } = {},
) {
  await sql.begin(async (tx) => {
    await lockInstanceRevision(tx);
    const standings = await readSourceStandings(tx);
    const material = await sourcesWithMaterial(tx, [...standings.keys()]);
    const { withdrewExtras } = await syncSourcesIn(
      tx,
      sources,
      new Map(
        sources.map((entry) => [
          entry.id,
          transitionPolicy({
            standing: standings.get(entry.id)?.policy,
            declared: declarationsOf(entry),
            history: material.has(entry.id),
            restore,
          }),
        ]),
      ),
    );
    if (withdrewExtras) await advanceInstanceRevision(tx, { restricts: true });
  });
}

/**
 * {@link syncSources} within the caller's transaction, with what it commits
 * beside the catalogue, under the policies the caller came to: one for every
 * given source. The caller holds the instance revision and must advance its
 * restrictive revision if this sync withdraws federated extras.
 */
export async function syncSourcesIn(
  tx: postgres.TransactionSql,
  sources: readonly SourceEntry[],
  policies: ReadonlyMap<string, PolicyTransition>,
) {
  const undecided = sources.find((s) => !policies.has(s.id));
  if (undecided) throw new Error(`no policy was decided for source ${undecided.id}`);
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
    cadence_sec: s.cadenceSec,
    freshness_window_sec: s.freshnessWindowSec,
    raw_retention:
      s.keepsRawFiles === false && s.rawRetention !== "none"
        ? "unarchived"
        : (s.rawRetention ?? null),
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
  // Read the old flag before replacing it. An extras-only withdrawal leaves
  // the source's copy permission intact.
  const withdrawals = await tx<{ id: string }[]>`
    SELECT id FROM conditions.source
     WHERE extras_federate AND id = ANY(${rows.filter((r) => !r.extras_federate).map((r) => r.id)}::text[])`;
  if (rows.length > 0) {
    await tx`
      INSERT INTO conditions.source (
        id, domain, format, product, access_mode, tier, country, subdivision, operator,
        license, license_url, attribution, rights, cadence_sec,
        freshness_window_sec, raw_retention, extras_allow, extras_federate, lane_numbering,
        parent_source_id, policy_ids, selection_state, credit_name, credit_url, credit_notice, active, updated_at
      )
      SELECT r.id, r.domain, r.format, r.product, r.access_mode, r.tier, r.country,
        r.subdivision, r.operator, r.license, r.license_url, r.attribution, r.rights,
        r.cadence_sec, r.freshness_window_sec, r.raw_retention,
        ARRAY(SELECT jsonb_array_elements_text(r.extras_allow)), r.extras_federate,
        r.lane_numbering, r.parent_source_id,
        CASE WHEN r.policy_ids IS NULL THEN NULL
             ELSE ARRAY(SELECT jsonb_array_elements_text(r.policy_ids)) END,
        r.selection_state, r.credit_name, r.credit_url, r.credit_notice, r.active, now()
      FROM jsonb_to_recordset(${tx.json(rows as never)}) AS r(
        id text, domain text, format text, product text, access_mode text, tier text,
        country text, subdivision text, operator text, license text, license_url text,
        attribution text, rights jsonb, cadence_sec int, freshness_window_sec int,
        raw_retention text, extras_allow jsonb, extras_federate boolean, lane_numbering text,
        parent_source_id text, policy_ids jsonb, selection_state text, credit_name text, credit_url text, credit_notice text, active boolean
      )
      ON CONFLICT (id) DO UPDATE SET
        domain = excluded.domain, format = excluded.format, product = excluded.product,
        access_mode = excluded.access_mode, tier = excluded.tier, country = excluded.country,
        subdivision = excluded.subdivision, operator = excluded.operator,
        license = excluded.license, license_url = excluded.license_url,
        attribution = excluded.attribution, rights = excluded.rights,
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
  // A new row grants nothing yet, so it counts as withheld since now, not since never.
  await tx`
    UPDATE conditions.source s SET copy_withheld_since = now()
     WHERE copy_withheld_since IS NULL AND ${tx.unsafe(withheldFrom("s", "copy"))}`;
  await applySourcePolicies(
    tx,
    policies,
    withdrawals.map(({ id }) => id),
  );
  return { withdrewExtras: withdrawals.length > 0 };
}
