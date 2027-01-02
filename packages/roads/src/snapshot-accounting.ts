import type { SnapshotAccounting } from "@openconditions/ingest-framework/importer";
import type { ReconciledRoadSnapshot } from "./snapshot.js";

/** A reconciled snapshot's counts, and how many accepted records each situation folds. */
export function roadSnapshotAccounting(
  snapshot: ReconciledRoadSnapshot,
  members: ReadonlyMap<string, readonly string[]>,
): SnapshotAccounting {
  return {
    inputCount: snapshot.inputCount,
    uniqueCount: snapshot.uniqueCount,
    duplicates: snapshot.duplicates,
    accepted: snapshot.acceptedIds.length,
    terminal: snapshot.terminalIds.length,
    unlocatable: snapshot.unlocatableIds.length,
    situationRecords: Object.fromEntries(
      [...members].map(([id, events]) => [id, new Set(events).size]),
    ),
  };
}
