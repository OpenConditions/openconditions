/**
 * Federation of model records: the subscriber filter applied at source to every page of records before it
 * leaves the instance. Federation is always public scope: only records whose
 * licence is public leave, whatever the subscriber asks. Crowd records pass
 * once corroborated by default, and a delete tombstone always passes,
 * because a retraction must reach every subscriber that might still hold
 * the record. So does an erasure, which names a place and no record.
 */
import { type EgressRecord, publicRecords } from "@openconditions/ingest-framework";
import type { RecordClass } from "@openconditions/model";
import type { Geometry } from "geojson";
import { intersectsBbox } from "./bbox.js";
import { DEFAULT_MIN_EVIDENCE_TIER, EVIDENCE_TIERS } from "./contract/selection.js";
import type { OutboxOperation } from "./outbox.js";

/** The parts of a stored model record federation reads. */
export interface FederatedRecord extends EgressRecord {
  id: string;
  class: RecordClass;
  revision?: number;
  kind: string;
  domain: string;
  location: { geometry: unknown };
  provenance: EgressRecord["provenance"] & {
    origin: string;
    sourceId: string;
    accessMode: string;
    sourceUpdatedAt?: string;
    privacy: { class: string };
  };
  freshness: { fetchedAt: string };
  evidence?: { state: string };
  extras?: Record<string, unknown>;
}

/** One outbox entry; the journal's columns say what it is without reading its record. */
export interface OutboxEntry<R extends FederatedRecord = FederatedRecord> {
  seq: number;
  txid: string;
  sourceId: string;
  /** The history its version belongs to; empty for a source no history is kept of any more. */
  sourceEpoch: string;
  /** Its place among the changes of its source: the version, and its order in it. */
  version: number;
  ordinal: number;
  operation: OutboxOperation;
  recordClass: RecordClass;
  /** Where the record stands among its source's rows of the class. */
  position: number;
  createdAt: string;
  /** Which record it was; an erasure says its place alone. */
  recordId?: string;
  canonicalId?: string | null;
  kind?: string;
  domain?: string;
  /** The point-in-time record; absent on delete entries. */
  record?: R;
  tombstone?: true;
  reason?: string;
  /** On a delete: the revision the record ended at. */
  revision?: number;
}

export interface RecordFilter {
  /** [west, south, east, north]; kept when the geometry's bbox intersects. */
  bbox?: [number, number, number, number];
  /** Situations, features and offers: a reading has no entry. */
  classes?: RecordClass[];
  kinds?: string[];
  domains?: string[];
  privacyClasses?: string[];
  /**
   * Weakest crowd evidence to pass (default "corroborated"); feed records are
   * never gated by it, and neither is a negated or expired crowd record.
   */
  minEvidenceTier?: string;
  /** Drop records last stated more than this many seconds ago. */
  maxAgeSec?: number;
}

/** Every key of {@link RecordFilter}, so a key added there must be added here too. */
const RECORD_FILTER_KEY_SET: Record<keyof RecordFilter, true> = {
  bbox: true,
  classes: true,
  kinds: true,
  domains: true,
  privacyClasses: true,
  minEvidenceTier: true,
  maxAgeSec: true,
};

/**
 * The filter keys this build knows: the keys a subscription's filter may
 * hold, the filter parameters of an outbox query, and what the
 * actor document advertises as `subscriptionFilters`. Anything else is
 * refused rather than ignored, since ignoring it would send a subscriber more
 * than it asked for.
 */
export const RECORD_FILTER_KEYS = Object.freeze(
  Object.keys(RECORD_FILTER_KEY_SET) as (keyof RecordFilter)[],
);

/**
 * Crowd states that withdraw a report. They have no tier rank, yet must pass
 * the tier gate: the filter cannot know whether the subscriber holds the
 * corroborated copy, and a subscriber that does would otherwise keep showing
 * it until the origin's delete arrives. A withdrawn report claims nothing a
 * subscriber could act on, so passing it to one that never held it is harmless.
 */
const WITHDRAWN_STATES = new Set(["negated", "expired"]);

const TIER_RANK = new Map<string, number>(EVIDENCE_TIERS.map((tier, rank) => [tier, rank]));
const DEFAULT_MIN_EVIDENCE_RANK = EVIDENCE_TIERS.indexOf(DEFAULT_MIN_EVIDENCE_TIER);

/** When a record was last stated: by its publisher, or else fetched. */
function statedAt(record: FederatedRecord): number {
  return Date.parse(record.provenance.sourceUpdatedAt ?? record.freshness.fetchedAt);
}

const isCrowd = (record: FederatedRecord) =>
  record.provenance.origin === "crowd" || record.provenance.privacy.class === "crowd_pseudonym";

/**
 * Applies a subscriber's filter to a page of entries. Classes, kinds and
 * domains are read from the journal columns; a record that fails any
 * constraint is dropped and leaves a gap in the sequence.
 */
export function applyRecordFilter<E extends OutboxEntry>(
  entries: readonly E[],
  filter: RecordFilter | undefined,
  now: string,
): E[] {
  const minRank =
    TIER_RANK.get(filter?.minEvidenceTier ?? DEFAULT_MIN_EVIDENCE_TIER) ??
    DEFAULT_MIN_EVIDENCE_RANK;
  const nowMs = Date.parse(now);
  const out: E[] = [];
  for (const item of entries) {
    const entry = item as OutboxEntry;
    const record = entry.record;
    if (entry.operation === "delete" || entry.operation === "erase" || record === undefined) {
      out.push(item);
      continue;
    }
    if (filter?.classes !== undefined && !filter.classes.includes(entry.recordClass)) continue;
    if (filter?.domains !== undefined && !filter.domains.includes(entry.domain ?? "")) continue;
    if (filter?.kinds !== undefined && !filter.kinds.includes(entry.kind ?? "")) continue;
    if (isCrowd(record) && WITHDRAWN_STATES.has(record.evidence?.state ?? "")) {
      // A report the crowd withdrew goes out as a retraction: a subscriber
      // holding it ends its copy, and one the tier kept it from learns
      // nothing of what it said.
      const { record: _content, ...ref } = entry;
      out.push({
        ...ref,
        operation: "delete",
        tombstone: true,
        reason: record.evidence?.state === "expired" ? "expired" : "withdrawn",
        ...(record.revision === undefined ? {} : { revision: record.revision }),
      } as E);
      continue;
    }
    if (isCrowd(record)) {
      const rank = TIER_RANK.get(record.evidence?.state ?? "");
      if (rank === undefined || rank < minRank) continue;
    }
    if (filter?.maxAgeSec !== undefined) {
      const at = statedAt(record);
      if (!Number.isFinite(at) || nowMs - at > filter.maxAgeSec * 1000) continue;
    }
    if (filter?.bbox !== undefined) {
      const geometry = record.location.geometry as Geometry | null;
      if (geometry === null || !intersectsBbox(geometry, filter.bbox)) continue;
    }
    if (
      filter?.privacyClasses !== undefined &&
      !filter.privacyClasses.includes(record.provenance.privacy.class)
    ) {
      continue;
    }
    // Federation is always public scope: no subscriber can ask for more.
    const [exported] = publicRecords([record]);
    if (exported === undefined) continue;
    out.push({ ...entry, record: exported } as E);
  }
  return out;
}
