/**
 * Receiving a peer's model record. The peer's registry may differ from ours:
 * what we do not run is skipped, a newer minor's extra fields are dropped,
 * and anything else that fails validation is rejected. What the peer must
 * never send — another instance's record, an on-demand answer, a fused row —
 * is rejected outright, and a reporter's key never survives receipt.
 */
import {
  type Admission,
  admitRecord,
  federationEligible,
  type Registry,
  TOMBSTONE_REASONS,
} from "@openconditions/model";

type TombstoneReason = (typeof TOMBSTONE_REASONS)[number];

/** Why a record ended, in the model's vocabulary. A peer on a later one may say what this build does not know. */
export const tombstoneReason = (reason: unknown): TombstoneReason =>
  (TOMBSTONE_REASONS as readonly unknown[]).includes(reason)
    ? (reason as TombstoneReason)
    : "withdrawn";

export interface SendingPeer {
  /** The peer the record came from; it must be the record's own instance. */
  peerInstanceId: string;
  /** The schema versions the peer advertises. */
  peerVersions: readonly string[];
}

/**
 * Admits one record a peer sent. The record keeps its id, canonical id,
 * instance and evidence as the peer stated them. Who sent it is this instance's
 * word and no part of it: whoever shows the record adds that to its origin chain.
 */
export function admitFederatedRecord(
  registry: Registry,
  peer: SendingPeer,
  wire: unknown,
): Admission {
  if (wire === null || typeof wire !== "object" || Array.isArray(wire)) {
    return {
      admitted: false,
      issues: [{ path: [], code: "invalid_type", message: "a record is an object" }],
    };
  }
  const record = wire as Record<string, unknown>;
  const provenance = record["provenance"] as Record<string, unknown> | null | undefined;
  if (provenance === null || typeof provenance !== "object") {
    return {
      admitted: false,
      issues: [{ path: ["provenance"], code: "invalid_type", message: "provenance is missing" }],
    };
  }
  const relayed = (field: string, whose: string): Admission => ({
    admitted: false,
    issues: [
      {
        path: ["provenance", field],
        code: "relayed",
        message: `a peer sends its own records only; this one ${whose}`,
      },
    ],
  });
  const { reporter: _reporter, originChain, ...kept } = provenance;
  const chain = originChain ?? [];
  if (kept["instanceId"] !== peer.peerInstanceId)
    return relayed("instanceId", `is ${String(kept["instanceId"])}'s`);
  if (!Array.isArray(chain) || chain.length > 0) return relayed("originChain", "was given to it");
  if (!federationEligible(record as never)) {
    return {
      admitted: false,
      issues: [
        {
          path: ["provenance"],
          code: "never_federated",
          message: "on-demand answers and fused rows never leave their instance",
        },
      ],
    };
  }
  return admitRecord(registry, peer.peerVersions, { ...record, provenance: kept });
}
