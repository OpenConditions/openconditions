import { recordWithheld, type SourceExit } from "@openconditions/core";
import type { RevisionedClass } from "@openconditions/core/server";
import {
  type FederableRecord,
  federatedSnapshot,
  isPublicRecord,
  publicRecords,
} from "@openconditions/ingest-framework";
import { federationEligible } from "@openconditions/model";
import type { ColumnSpec } from "./bulk.js";

type Rec = Record<string, unknown>;

/** A stored record around one change, each side with its evidence; none before an insertion. */
export interface RecordChange {
  before: Rec | undefined;
  after: Rec;
}

/**
 * Who could see a record: what a reader's kinds, area, urgency and evidence
 * limits are held against, without what the record says.
 */
export interface SelectionFacts {
  /** What it was then: a record can become of another kind. */
  kind: string;
  /** `[west, south, east, north]`; null for a record that is nowhere. */
  bbox: [number, number, number, number] | null;
  /** It closes a road or all its lanes, or is an incident. */
  priority: boolean;
  /** The evidence state of a crowd report. */
  evidence?: string;
}

/** Only the previous side needs these filters. A new state already has its snapshot. */
export interface PriorSelectionFacts extends SelectionFacts {
  domain: string;
  privacy?: string;
  statedAt?: string;
  origin?: string;
}

/** An event before its place in the source's order. */
export interface RecordEvent {
  operation: "create" | "update" | "delete";
  record_id: string;
  canonical_id: unknown;
  kind: unknown;
  domain: unknown;
  revision: unknown;
  snapshot: Rec | null;
  tombstone_reason: string | null;
  before: PriorSelectionFacts | null;
  after: SelectionFacts | null;
}

export const EVENT_COLUMNS: ColumnSpec[] = [
  { name: "txid", type: "xid8" },
  { name: "source_id", type: "text" },
  { name: "version", type: "bigint" },
  { name: "ordinal", type: "integer" },
  { name: "position", type: "bigint" },
  { name: "operation", type: "text" },
  { name: "record_class", type: "text" },
  { name: "record_id", type: "text" },
  { name: "canonical_id", type: "text" },
  { name: "kind", type: "text" },
  { name: "domain", type: "text" },
  { name: "revision", type: "integer" },
  { name: "snapshot", type: "jsonb" },
  { name: "tombstone_reason", type: "text" },
  { name: "before", type: "jsonb" },
  { name: "after", type: "jsonb" },
];

/** The rights of a record's source an event is made under. */
interface SourceRights {
  /** The exits closed to the source; a peer's copy is one. */
  withheld: readonly SourceExit[];
  federateExtras: boolean;
}

/** Who a source's record may be shown to, null when to nobody: it ended, or may not leave here. */
function selectionOf(
  cls: RevisionedClass,
  record: Rec | undefined,
  rights: SourceRights,
): SelectionFacts | null {
  if (record === undefined || record["tombstone"] !== undefined) return null;
  const { origin } = record["provenance"] as { origin?: string };
  if (recordWithheld(rights.withheld, origin, "copy")) return null;
  const stated = record as unknown as FederableRecord;
  if (!federationEligible(stated) || !isPublicRecord(stated)) return null;
  const evidence = (record["evidence"] as { state?: string } | undefined)?.state;
  // A crowd report claims nothing until its evidence is weighed.
  if (origin === "crowd" && evidence === undefined) return null;
  return {
    kind: record["kind"] as string,
    bbox: bboxOf((record["location"] as { geometry?: unknown } | undefined)?.geometry),
    priority: cls === "situation" && isUrgent(record),
    ...(evidence === undefined ? {} : { evidence }),
  };
}

function beforeOf(
  cls: RevisionedClass,
  record: Rec | undefined,
  rights: SourceRights,
): PriorSelectionFacts | null {
  const facts = selectionOf(cls, record, rights);
  if (!facts || !record) return null;
  const { origin, privacy, sourceUpdatedAt } = record["provenance"] as {
    origin?: string;
    privacy?: { class?: string };
    sourceUpdatedAt?: string;
  };
  const statedAt =
    sourceUpdatedAt ?? (record["freshness"] as { fetchedAt?: string } | undefined)?.fetchedAt;
  return {
    ...facts,
    domain: record["domain"] as string,
    ...(origin === undefined ? {} : { origin }),
    ...(privacy?.class === undefined ? {} : { privacy: privacy.class }),
    ...(statedAt === undefined ? {} : { statedAt }),
  };
}

function isUrgent(situation: Rec): boolean {
  if (situation["kind"] === "incident") return true;
  return ((situation["effects"] as Rec[] | undefined) ?? []).some(
    (e) =>
      e["kind"] === "closure" ||
      (e["kind"] === "lane_restriction" && e["vehicleImpact"] === "all_lanes_closed"),
  );
}

/** The box around every position of a GeoJSON geometry. */
function bboxOf(geometry: unknown): [number, number, number, number] | null {
  const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  const visit = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    const [x, y] = value;
    if (typeof x === "number" && typeof y === "number") {
      box[0] = Math.min(box[0], x);
      box[1] = Math.min(box[1], y);
      box[2] = Math.max(box[2], x);
      box[3] = Math.max(box[3], y);
      return;
    }
    for (const inner of value) visit(inner);
  };
  const walk = (g: unknown): void => {
    const { coordinates, geometries } = (g ?? {}) as Rec;
    visit(coordinates);
    if (Array.isArray(geometries)) for (const member of geometries) walk(member);
  };
  walk(geometry);
  return box[0] === Infinity ? null : box;
}

/** The record as an event keeps it: what the public could see of it at that change. */
function publicSnapshot(record: Rec, rights: SourceRights): Rec {
  const snapshot = federatedSnapshot(record as unknown as FederableRecord, rights);
  const [exported] = snapshot === undefined ? [] : publicRecords([snapshot]);
  if (exported === undefined) throw new Error(`record ${String(record["id"])} is not public`);
  return exported as unknown as Rec;
}

/** The tombstone reason that erases a record: the rights to it were revoked. */
export const ERASURE_REASON = "rights_revoked";

const reasonOf = (record: Rec) =>
  (record["tombstone"] as { reason?: string } | undefined)?.reason ?? "withdrawn";

/** What every event says of its record. */
const subjectOf = (record: Rec) => ({
  record_id: record["id"] as string,
  canonical_id: record["canonicalId"] ?? null,
  kind: record["kind"],
  domain: record["domain"],
  revision: record["revision"],
});

/** The event of one change, or undefined when nobody could see the record before or after it. */
export function eventOf(
  cls: RevisionedClass,
  change: RecordChange,
  rights: SourceRights,
): RecordEvent | undefined {
  const before = beforeOf(cls, change.before, rights);
  const after = selectionOf(cls, change.after, rights);
  if (after === null) return before === null ? undefined : endOf(cls, change, rights);
  return {
    ...subjectOf(change.after),
    operation: before === null ? "create" : "update",
    snapshot: publicSnapshot(change.after, rights),
    tombstone_reason: null,
    before,
    after,
  };
}

/**
 * The delete that ends a record for whoever could see it before. A source
 * withheld since was not when it was told of.
 */
export function endOf(
  cls: RevisionedClass,
  { before, after }: RecordChange,
  rights: SourceRights,
): RecordEvent {
  return {
    ...subjectOf(after),
    operation: "delete",
    snapshot: null,
    tombstone_reason: reasonOf(after),
    before: beforeOf(cls, before, { ...rights, withheld: [] }),
    after: null,
  };
}
