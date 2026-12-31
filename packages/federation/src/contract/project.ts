import {
  type EgressRecord,
  federatedSnapshot,
  publicRecords,
} from "@openconditions/ingest-framework";
import type { RecordClass } from "@openconditions/model";
import { meetsArea } from "./area.js";
import { admittedEvidence, type Selection } from "./selection.js";

/** The parts of a stored record a grant is held against. */
export interface PublishedRecord extends EgressRecord {
  id: string;
  class: RecordClass;
  kind: string;
  property?: string;
  location: { geometry: unknown };
  provenance: EgressRecord["provenance"] & {
    origin: string;
    sourceId: string;
    accessMode: string;
    originChain?: readonly unknown[];
    privacy: { class: string };
  };
  evidence?: { state: string };
  tombstone?: unknown;
}

const isCrowd = ({ provenance }: PublishedRecord) =>
  provenance.origin === "crowd" || provenance.privacy.class === "crowd_pseudonym";

/** Whether a record is of the kind (a reading: the property) and class a selection covers. */
export function selectsKind(
  selection: Selection,
  record: { class: RecordClass; kind: string; property?: string },
): boolean {
  if (selection.coverage[record.class] === undefined) return false;
  return record.class === "observation"
    ? (selection.properties ?? []).includes(record.property ?? "")
    : (selection.kinds?.includes(record.kind) ?? true);
}

/**
 * The record a grant's holder may have of a stored one, or undefined when it
 * may have none: the one projection every page, event and push goes through.
 * It is what the public scope shows of the record, exactly: only public
 * licences, no reporter, extras only of a source that federates them. An
 * ended record, an on-demand answer, a fused row, a record this instance was
 * itself given by a peer, a crowd report whose evidence is weaker than asked
 * for or was withdrawn, and one whose geometry does not meet the area are
 * nobody's to have.
 */
export function projectRecord<R extends PublishedRecord>(
  record: R,
  selection: Selection,
  opts: { federateExtras: boolean },
): R | undefined {
  if (record.tombstone !== undefined || record.provenance.sourceId !== selection.source) {
    return undefined;
  }
  if (!selectsKind(selection, record)) return undefined;
  if ((record.provenance.originChain?.length ?? 0) > 0) return undefined;
  if (
    isCrowd(record) &&
    !(admittedEvidence(selection) as string[]).includes(record.evidence?.state ?? "")
  ) {
    return undefined;
  }
  if (selection.area !== undefined && !meetsArea(record.location.geometry, selection.area)) {
    return undefined;
  }
  const snapshot = federatedSnapshot(record, opts);
  return snapshot === undefined ? undefined : publicRecords([snapshot])[0];
}
