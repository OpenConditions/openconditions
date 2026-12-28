import type { RecordDraft } from "@openconditions/ingest-framework";

/** An incoming facility left out of a publication, and the claim that keeps it out. */
export interface OwnershipConflict {
  id: string;
  evseId: string;
  /** The facility whose stored, unexpired record holds the EVSE. */
  owner: string;
}

/** Raw identity claims, so they count even when unresolved counts made the parser withhold components. */
function claims(record: Record<string, unknown>): string[] {
  const extras = record["extras"] as Record<string, unknown> | undefined;
  return Array.from({ length: 6 }, (_, i) => extras?.[`internationalt_id${i || ""}`])
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().replaceAll("*", "").toUpperCase());
}

/**
 * Sets aside the incoming facilities that claim an EVSE of a stored record
 * this poll does not replace. A facility set aside keeps its own stored
 * record, whose claims then hold against the rest of the poll too, so the
 * check repeats until no accepted facility conflicts.
 */
export function setAsideOwnershipConflicts(
  incoming: readonly RecordDraft[],
  retained: readonly Record<string, unknown>[],
): { accepted: RecordDraft[]; conflicts: OwnershipConflict[] } {
  const stored = new Map(retained.map((record) => [String(record["id"]), record]));
  const owners = new Map<string, string>();
  const hold = (id: string): void => {
    const record = stored.get(id);
    if (!record) return;
    for (const evseId of claims(record)) if (!owners.has(evseId)) owners.set(evseId, id);
  };
  const incomingIds = new Set(incoming.map((f) => String(f["id"])));
  for (const id of stored.keys()) if (!incomingIds.has(id)) hold(id);

  const conflicts: OwnershipConflict[] = [];
  let accepted = [...incoming];
  let before: number;
  do {
    before = accepted.length;
    accepted = accepted.filter((f) => {
      const id = String(f["id"]);
      for (const evseId of claims(f)) {
        const owner = owners.get(evseId);
        if (owner === undefined) continue;
        conflicts.push({ id, evseId, owner });
        hold(id);
        return false;
      }
      return true;
    });
  } while (accepted.length < before);
  return { accepted, conflicts };
}

/** One conflict, naming the EVSE and both facilities. */
export function describeConflict({ id, evseId, owner }: OwnershipConflict): string {
  return `${id} claims EVSE ${evseId} of retained ${owner}`;
}

/** The status text of a poll's conflicts, the first few named. */
export function describeConflicts(conflicts: readonly OwnershipConflict[]): string {
  const named = conflicts.slice(0, 5).map(describeConflict).join("; ");
  const more = conflicts.length > 5 ? `; and ${conflicts.length - 5} more` : "";
  return `GeoFA: retained EVSE ownership conflict (${conflicts.length} set aside): ${named}${more}`;
}
