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
 * record, whose claims then hold against the rest of the poll too.
 */
export function setAsideOwnershipConflicts(
  incoming: readonly RecordDraft[],
  retained: readonly Record<string, unknown>[],
): { accepted: RecordDraft[]; conflicts: OwnershipConflict[] } {
  const stored = new Map(retained.map((record) => [String(record["id"]), record]));
  const claimants = new Map<string, string[]>();
  const incomingIds = new Set<string>();
  for (const feature of incoming) {
    const id = String(feature["id"]);
    incomingIds.add(id);
    for (const evseId of claims(feature)) {
      const ids = claimants.get(evseId);
      if (ids) ids.push(id);
      else claimants.set(evseId, [id]);
    }
  }

  const conflicts = new Map<string, OwnershipConflict>();
  // Stored records that outlive the poll; the loop also visits those it adds.
  const holders = [...stored.keys()].filter((id) => !incomingIds.has(id));
  for (const owner of holders) {
    const record = stored.get(owner);
    if (!record) continue;
    for (const evseId of claims(record)) {
      for (const id of claimants.get(evseId) ?? []) {
        if (id === owner || conflicts.has(id)) continue;
        conflicts.set(id, { id, evseId, owner });
        holders.push(id);
      }
    }
  }
  return {
    accepted: incoming.filter((f) => !conflicts.has(String(f["id"]))),
    conflicts: [...conflicts.values()],
  };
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
