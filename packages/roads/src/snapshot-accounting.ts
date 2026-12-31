import type { SnapshotAccounting } from "@openconditions/ingest-framework/importer";
import { sourceRecordId } from "@openconditions/model";
import type { ReconciledRoadSnapshot } from "./snapshot.js";

/**
 * A reconciled snapshot's counts, with the situations and ids of the records
 * it could not place, and how many accepted records each situation folds.
 */
export function roadSnapshotAccounting(
  snapshot: ReconciledRoadSnapshot,
  sourceId: string,
  members: ReadonlyMap<string, readonly string[]>,
): SnapshotAccounting {
  const localOf = (id: string) =>
    id.startsWith(`${sourceId}:`) ? id.slice(sourceId.length + 1) : id;
  const unlocatable = snapshot.records.filter((r) => r.disposition === "unlocatable");
  const situations = new Set<string>();
  for (const r of unlocatable) {
    // A grouped record belongs to its source situation; a record split out by
    // nature forms its own. Both are named, so neither can be ended.
    situations.add(sourceRecordId("situation", sourceId, localOf(r.id)));
    if (r.situationId) situations.add(sourceRecordId("situation", sourceId, r.situationId));
  }
  return {
    inputCount: snapshot.inputCount,
    uniqueCount: snapshot.uniqueCount,
    duplicates: snapshot.duplicates,
    accepted: snapshot.acceptedIds.length,
    terminal: snapshot.terminalIds.length,
    unlocatable: unlocatable.length,
    unlocatableSituations: [...situations].sort(),
    unlocatableRecords: unlocatable.map((r) => localOf(r.id)).sort(),
    situationRecords: Object.fromEntries(
      [...members].map(([id, events]) => [id, new Set(events).size]),
    ),
  };
}
