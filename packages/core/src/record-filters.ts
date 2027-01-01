import { type GrantedUse, grantedUse, noneWithheld, recordMayTake } from "./source-exits.js";

/**
 * Who a read is for: anyone, or the instance's operator alone, whose
 * application shows the data to its users. Either leaves out the sources
 * withheld from it (`conditions.source.withheld`).
 */
export type Scope = "public" | "operator";

/** What a read of a source's own records is to that source. */
export const readExit = (scope: Scope) => (scope === "operator" ? "read" : "share");

/** What a grant has to be for to have its records read in `scope`. */
export const readUse = (scope: Scope): GrantedUse => grantedUse(readExit(scope));

/** What a read of a product sources were worked into is to each of them. */
export const derivedExit = (scope: Scope) => (scope === "operator" ? "derive" : "share_derived");

/** Filters every record collection takes, on a class table's promoted kernel columns. */
export interface RecordFilters {
  scope: Scope;
  /** west, south, east, north. */
  bbox?: [number, number, number, number];
  kinds?: readonly string[];
  types?: readonly string[];
  domain?: string;
  sources?: readonly string[];
  origins?: readonly string[];
}

// With one source, ordering by (source_id, id) preserves id order and lets
// PostgreSQL start at that feed in the composite index. Keep id alone when
// another filter could narrow the scan. Callers also check class-specific filters.
export function hasOnlySourceFilter(f: RecordFilters): boolean {
  return (
    f.sources?.length === 1 &&
    !f.bbox &&
    !f.kinds?.length &&
    !f.types?.length &&
    !f.domain &&
    !f.origins?.length
  );
}

/**
 * The WHERE clauses `scope` adds over the table aliased `t`, which has a
 * `source_id`: nothing of a source withheld from it. A source the
 * catalogue does not know (a peer's, the crowd's) is not withheld.
 */
export function scopeClauses(t: string, scope: Scope): string[] {
  return [noneWithheld(`${t}.source_id`, readExit(scope), true)];
}

/** {@link scopeClauses} over a class table, whose records can be derived ones. */
export function recordScopeClauses(t: string, scope: Scope): string[] {
  return [recordMayTake(t, readExit(scope))];
}

/**
 * The WHERE clauses of `f` over the table aliased `t`, binding values through
 * `p` (which returns the placeholder of a bound value).
 */
export function recordFilterClauses(
  t: string,
  f: RecordFilters,
  p: (value: unknown) => string,
): string[] {
  const clauses = recordScopeClauses(t, f.scope);
  if (f.bbox) clauses.push(inBox(`${t}.geom`, f.bbox, p));
  if (f.kinds?.length) clauses.push(`${t}.kind = ANY(${p([...f.kinds])}::text[])`);
  if (f.types?.length) clauses.push(`${t}.type = ANY(${p([...f.types])}::text[])`);
  if (f.domain) clauses.push(`${t}.domain = ${p(f.domain)}`);
  if (f.sources?.length) clauses.push(`${t}.source_id = ANY(${p([...f.sources])}::text[])`);
  if (f.origins?.length) clauses.push(`${t}.origin = ANY(${p([...f.origins])}::text[])`);
  return clauses;
}

/**
 * `geom` meets the box `[west, south, east, north]`. The geometry itself, not
 * its bounding box: a zone with parts either side of the antimeridian has a
 * box spanning every longitude, and would meet any box at its latitudes. The
 * spatial index still narrows the candidates first.
 */
export function inBox(
  geom: string,
  [w, s, e, n]: readonly [number, number, number, number],
  p: (value: unknown) => string,
): string {
  return `ST_Intersects(${geom}, ST_MakeEnvelope(${p(w)}, ${p(s)}, ${p(e)}, ${p(n)}, 4326))`;
}

/** A positional-parameter binder: `p(value)` appends the value and returns its placeholder. */
export function binder(params: unknown[]): (value: unknown) => string {
  return (value) => {
    params.push(value);
    return `$${params.length}`;
  };
}
