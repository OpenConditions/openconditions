import type { Scope } from "@openconditions/core";

/** What this caller authorizes for this read, independent of the instance's feed approvals. */
export interface ReadAccess {
  scope: Scope;
  acquisition?: "stored" | "interactive";
  acquireSource?: readonly string[];
  /** Result filters can only narrow the set of useful lookups. */
  sources?: readonly string[];
  origins?: readonly string[];
  at?: Date | string;
  since?: Date | string;
  cursor?: string;
}

/** A continuation or a query for a specified time cannot renew an earlier search. */
export function isInteractive(q: ReadAccess): boolean {
  return (
    q.scope === "operator" &&
    q.acquisition === "interactive" &&
    Array.isArray(q.acquireSource) &&
    q.acquireSource.length > 0 &&
    q.at === undefined &&
    q.since === undefined &&
    q.cursor === undefined &&
    (q.origins === undefined || q.origins.includes("feed"))
  );
}

/** Check before planning and before joining even an existing cell fetch. */
export function mayAcquire(q: ReadAccess, source: string): boolean {
  return (
    isInteractive(q) &&
    q.acquireSource?.includes(source) === true &&
    (q.sources === undefined || q.sources.includes(source))
  );
}
