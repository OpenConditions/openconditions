import type { ClaimFacts } from "@openconditions/importer-contract";
import type { RecordDraft } from "@openconditions/ingest-framework";

/** An incoming feature left out of a publication, and the claim that keeps it out. */
export interface OwnershipConflict {
  id: string;
  /** What it claims, such as `EVSE DKSPAE1`. */
  claimed: string;
  /** The feature whose stored, unexpired record holds the id. */
  owner: string;
}

/** What a scheme's ids name, and the form two spellings of one are compared in. */
const SCHEMES: Readonly<
  Record<ClaimFacts["scheme"], { names: string; canonical: (id: string) => string }>
> = {
  emi3: { names: "EVSE", canonical: (id) => id.replace(/[*\s]/g, "").toUpperCase() },
};

/**
 * The ids a record claims, as the source wrote them down in its extras: they
 * count even where the reader could not make components of them.
 */
function claimsOf(record: Record<string, unknown>, { scheme, extras }: ClaimFacts): string[] {
  const held = (record["extras"] ?? {}) as Record<string, unknown>;
  return extras.flatMap((name) => {
    const value = held[name];
    if (typeof value !== "string" && typeof value !== "number") return [];
    const id = SCHEMES[scheme].canonical(String(value));
    return id === "" ? [] : [id];
  });
}

/**
 * Sets aside the incoming features that claim an id of a stored record this
 * poll does not replace. A feature set aside keeps its own stored
 * record, whose claims then hold against the rest of the poll too.
 */
export function setAsideOwnershipConflicts(
  incoming: readonly RecordDraft[],
  retained: readonly Record<string, unknown>[],
  facts: ClaimFacts,
): { accepted: RecordDraft[]; conflicts: OwnershipConflict[] } {
  const stored = new Map(retained.map((record) => [String(record["id"]), record]));
  const claimants = new Map<string, string[]>();
  const incomingIds = new Set<string>();
  for (const feature of incoming) {
    const id = String(feature["id"]);
    incomingIds.add(id);
    for (const claimed of claimsOf(feature, facts)) {
      const ids = claimants.get(claimed);
      if (ids) ids.push(id);
      else claimants.set(claimed, [id]);
    }
  }

  const conflicts = new Map<string, OwnershipConflict>();
  // Stored records that outlive the poll; the loop also visits those it adds.
  const holders = [...stored.keys()].filter((id) => !incomingIds.has(id));
  for (const owner of holders) {
    const record = stored.get(owner);
    if (!record) continue;
    for (const claimed of claimsOf(record, facts)) {
      for (const id of claimants.get(claimed) ?? []) {
        if (id === owner || conflicts.has(id)) continue;
        conflicts.set(id, { id, claimed: `${SCHEMES[facts.scheme].names} ${claimed}`, owner });
        holders.push(id);
      }
    }
  }
  return {
    accepted: incoming.filter((f) => !conflicts.has(String(f["id"]))),
    conflicts: [...conflicts.values()],
  };
}

/** One conflict, naming the id and both features. */
export function describeConflict({ id, claimed, owner }: OwnershipConflict): string {
  return `${id} claims ${claimed} of retained ${owner}`;
}

/** The status text of a poll's conflicts, the first few named. */
export function describeConflicts(conflicts: readonly OwnershipConflict[]): string {
  const named = conflicts.slice(0, 5).map(describeConflict).join("; ");
  const more = conflicts.length > 5 ? `; and ${conflicts.length - 5} more` : "";
  return `retained ownership conflict (${conflicts.length} set aside): ${named}${more}`;
}
