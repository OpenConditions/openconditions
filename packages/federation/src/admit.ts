/**
 * Receiving a peer's model record. The peer's registry may differ from ours:
 * what we do not run is skipped, a newer minor's extra fields are dropped,
 * and anything else that fails validation is rejected. What the peer must
 * never send — another instance's record, an on-demand answer, a fused row —
 * is rejected outright, and a reporter's key never survives receipt.
 */
import { foreignId } from "@openconditions/core";
import {
  type Admission,
  admitRecord,
  federationEligible,
  RECORD_CLASSES,
  RECORD_ID_MAX_BYTES,
  type RecordClass,
  type Registry,
  TOMBSTONE_REASONS,
} from "@openconditions/model";

type TombstoneReason = (typeof TOMBSTONE_REASONS)[number];

/** Why a record ended, in the model's vocabulary. A peer on a later one may say what this build does not know. */
export const tombstoneReason = (reason: unknown): TombstoneReason =>
  (TOMBSTONE_REASONS as readonly unknown[]).includes(reason)
    ? (reason as TombstoneReason)
    : "withdrawn";

/** What one entry of a pushed page says, once its shape is checked. */
export type InboundEntry = {
  sourceId: string;
  /** The history of the source its version and position belong to. */
  sourceEpoch: string;
  version: number;
  recordClass: Exclude<RecordClass, "observation">;
  /** Where the record stands among the source's rows of its class. */
  position: number;
} & (
  | { operation: "create" | "update"; recordId: string; record: Record<string, unknown> }
  | { operation: "delete"; recordId: string; reason: TombstoneReason }
  /** The webhook filter no longer covers the position. A current grant still may. */
  | { operation: "exit"; recordId: string }
  /** The record at the place is erased; which it was is not said. */
  | { operation: "erase" }
);

const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

const isPlace = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

/** The record classes that have entries. */
const ENTRY_CLASSES = RECORD_CLASSES.filter((cls) => cls !== "observation");

/**
 * Reads one entry of a page `origin` pushed: a change carries its record, a
 * delete a reason and never a record, an erasure nothing but the place. The
 * record named is the source's by its id. A reason outside the model's
 * vocabulary reads as `withdrawn`. The record itself is checked on admission
 * ({@link admitFederatedRecord}).
 */
export function readInboundEntry(
  origin: string,
  wire: unknown,
): { ok: true; entry: InboundEntry } | { ok: false; reason: string; recordId?: string } {
  if (wire === null || typeof wire !== "object" || Array.isArray(wire)) {
    return { ok: false, reason: "malformed entry" };
  }
  const e = wire as Record<string, unknown>;
  const recordId = isString(e["recordId"]) ? e["recordId"] : undefined;
  const refuse = (reason: string) => ({
    ok: false as const,
    reason,
    ...(recordId === undefined ? {} : { recordId }),
  });
  const { version, position, operation } = e;
  if (
    !(ENTRY_CLASSES as readonly unknown[]).includes(e["recordClass"]) ||
    !isString(e["sourceId"]) ||
    !isString(e["sourceEpoch"]) ||
    !isPlace(version) ||
    !isPlace(position)
  ) {
    return refuse("malformed entry");
  }
  const head = {
    sourceId: e["sourceId"],
    sourceEpoch: e["sourceEpoch"],
    version,
    position,
    recordClass: e["recordClass"] as InboundEntry["recordClass"],
  };
  if (operation === "erase") {
    return recordId === undefined && e["record"] === undefined
      ? { ok: true, entry: { ...head, operation } }
      : refuse("an erasure names no record");
  }
  if (recordId === undefined || Buffer.byteLength(recordId) > RECORD_ID_MAX_BYTES) {
    return refuse("malformed entry");
  }
  const foreign = foreignId(recordId, head.recordClass, head.sourceId, origin);
  if (foreign !== undefined) return refuse(foreign);
  if (operation === "exit") {
    return e["record"] === undefined
      ? { ok: true, entry: { ...head, recordId, operation } }
      : refuse("an exit carries no record");
  }
  if (operation === "delete") {
    if (e["record"] !== undefined) return refuse("a delete carries no record");
    const reason = tombstoneReason(e["reason"]);
    return { ok: true, entry: { ...head, recordId, operation, reason } };
  }
  if (operation === "create" || operation === "update") {
    const record = e["record"] as Record<string, unknown> | null | undefined;
    if (record == null || typeof record !== "object") {
      return refuse(`a ${operation} carries its record`);
    }
    if (record["id"] !== recordId || record["class"] !== head.recordClass) {
      return refuse("the entry carries another record than it names");
    }
    return { ok: true, entry: { ...head, recordId, operation, record } };
  }
  return refuse("malformed entry");
}

export interface PeerReceipt {
  /** The peer the record came from; it must be the record's own instance. */
  peerInstanceId: string;
  /** The schema versions the peer advertises. */
  peerVersions: readonly string[];
  /** The local clock at receipt. */
  receivedAt: string;
}

interface Hop {
  instanceId: string;
  viaPeer?: string;
  receivedAt: string;
}

const isHop = (value: unknown): value is Hop =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Hop).instanceId === "string" &&
  typeof (value as Hop).receivedAt === "string";

/** The record's origin chain plus this receipt, each (instance, peer) hop once. */
function withReceipt(chain: unknown, receipt: Hop): Hop[] {
  const hops = [...(Array.isArray(chain) ? chain.filter(isHop) : []), receipt];
  const seen = new Set<string>();
  return hops.filter((hop) => {
    const key = `${hop.instanceId}\u0000${hop.viaPeer ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Admits one record a peer sent. The record keeps its id, canonical id,
 * instance and evidence as the peer stated them; its origin chain gains this
 * receipt. Storage assigns the local revision.
 */
export function admitFederatedRecord(
  registry: Registry,
  peer: PeerReceipt,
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
  if (provenance["instanceId"] !== peer.peerInstanceId) {
    return {
      admitted: false,
      issues: [
        {
          path: ["provenance", "instanceId"],
          code: "relayed",
          message: `a peer sends its own records only; this one is ${String(provenance["instanceId"])}'s`,
        },
      ],
    };
  }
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
  const { reporter: _reporter, ...kept } = provenance;
  const received = {
    ...record,
    provenance: {
      ...kept,
      originChain: withReceipt(provenance["originChain"], {
        instanceId: peer.peerInstanceId,
        viaPeer: peer.peerInstanceId,
        receivedAt: peer.receivedAt,
      }),
    },
  };
  return admitRecord(registry, peer.peerVersions, received);
}
