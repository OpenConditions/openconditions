import type { SignedSubClaim } from "@openconditions/contrib-core";
import { crowdLocalId } from "@openconditions/model";
import type postgres from "postgres";

/**
 * Store a vote on the caller's locked, eligible target. A nonce replay or
 * repeat vote adds nothing. Evidence has its own uniqueness check because
 * confirmations can also come from a report. A flag never adds evidence.
 */
export async function recordVote(
  tx: postgres.TransactionSql,
  recordClass: "situation" | "observation",
  id: string,
  subClaim: SignedSubClaim,
  now: string,
): Promise<boolean> {
  const action = subClaim.claimType;
  const subClaimId = crowdLocalId(subClaim.keyId, subClaim.nonce);
  const geom = subClaim.geometry === undefined ? null : JSON.stringify(subClaim.geometry);
  const inserted = await tx<{ id: string }[]>`
    INSERT INTO conditions.sub_claim
      (id, subject_class, subject_id, claim_type, key_id, reason, geom, signature, created_at)
    VALUES (
      ${subClaimId}, ${recordClass}, ${id}, ${action}, ${subClaim.keyId},
      ${subClaim.reason ?? null},
      ${geom === null ? null : tx`ST_SetSRID(ST_GeomFromGeoJSON(${geom}), 4326)`},
      ${subClaim.signature}, ${now}
    )
    ON CONFLICT DO NOTHING
    RETURNING id
  `;
  if (inserted.length === 0) return false;
  if (action === "flag") return true;

  await tx`
    INSERT INTO conditions.report_evidence
      (record_class, record_id, evidence_kind, actor_key_id, occurred_at, details)
    SELECT ${recordClass}, ${id}, ${action}, ${subClaim.keyId}, ${now},
           ${tx.json({ via: "sub-claim", subClaimId })}
    WHERE NOT EXISTS (
      SELECT 1 FROM conditions.report_evidence
      WHERE record_class = ${recordClass} AND record_id = ${id}
        AND evidence_kind = ${action}
        AND actor_key_id = ${subClaim.keyId}
    )
  `;
  return true;
}
