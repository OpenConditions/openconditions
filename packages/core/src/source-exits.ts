/**
 * What a source's data may not reach, worked out from its effective policy.
 * This table is the one statement of it: the stored `conditions.source.withheld`
 * is generated from it, and everything that lets data out tests that column.
 */

type Permission = "yes" | "no" | "unknown";
type GatedUse = "display" | "redistribute" | "derive" | "retain";

/** The part of a source's policy that decides where its data may go. */
export interface ExitPolicy {
  permissions: Readonly<Record<GatedUse, Permission>>;
  duties: { shareAlike: boolean };
}

/** What a peer's grant can be for; what was received under one is there for those uses alone. */
export const GRANTED_USES = ["display", "alerts", "routing"] as const;
export type GrantedUse = (typeof GRANTED_USES)[number];

interface ExitRule {
  /** Uses whose denial withholds the source; one left unsaid does not. */
  denied: readonly GatedUse[];
  /** Uses that have to be granted on evidence. */
  granted?: readonly GatedUse[];
  /** Whether share-alike withholds it: a mixed output cannot carry that duty. */
  shareAlike?: true;
  /** The use a grant of a peer has to be for; absent from an exit nothing received takes. */
  received?: GrantedUse;
}

/**
 * The ways a source's data leaves or is worked on, and for what was received
 * from a peer the use its grant has to name. Nothing here sends alerts or routes
 * by received data: an application that does names that use when it reads, as
 * `GET /situations?use=alerts` or in SQL (`conditions.peer_situations(at, 'alerts')`).
 *
 *  - `read`: the operator's own reads, which an application shows its users;
 *  - `share`: reads, streams, exports and tiles anyone may call;
 *  - `copy`: copies others keep, a peer's and the nightly archive's;
 *  - `derive`: products this instance works it into, for the operator;
 *  - `share_derived`: those products as anyone may read them;
 *  - `keep`: past states, raw files and the documents pollers resume from.
 * Commercial use has none of its own: who calls is not known here.
 */
export const SOURCE_EXITS = {
  read: { denied: ["display"], received: "display" },
  share: {
    denied: ["display"],
    granted: ["redistribute"],
    shareAlike: true,
    received: "display",
  },
  copy: { denied: ["display", "retain"], granted: ["redistribute"], shareAlike: true },
  derive: { denied: ["display", "derive"], received: "display" },
  share_derived: {
    denied: ["display"],
    granted: ["redistribute", "derive"],
    shareAlike: true,
    received: "display",
  },
  keep: { denied: ["retain"] },
} as const satisfies Record<string, ExitRule>;

export type SourceExit = keyof typeof SOURCE_EXITS;

const RULES = Object.entries(SOURCE_EXITS) as [SourceExit, ExitRule][];

/** The exits `policy` closes to its source. */
export function withheldExits({ permissions, duties }: ExitPolicy): SourceExit[] {
  return RULES.filter(
    ([, rule]) =>
      rule.denied.some((use) => permissions[use] === "no") ||
      rule.granted?.some((use) => permissions[use] !== "yes") ||
      (rule.shareAlike && duties.shareAlike),
  ).map(([exit]) => exit);
}

/** {@link withheldExits} as the SQL expression over the policy column `policy`. */
export function withheldExitsSql(policy: string): string {
  const permission = (use: GatedUse) => `${policy} #>> '{permissions,${use}}'`;
  const exits = RULES.map(([exit, rule]) => {
    const closed = [
      ...rule.denied.map((use) => `${permission(use)} = 'no'`),
      ...(rule.granted ?? []).map((use) => `${permission(use)} IS DISTINCT FROM 'yes'`),
      ...(rule.shareAlike ? [`${policy} #>> '{duties,shareAlike}' = 'true'`] : []),
    ];
    return `CASE WHEN ${closed.join(" OR ")} THEN '${exit}' END`;
  });
  return `array_remove(ARRAY[${exits.join(", ")}]::text[], NULL)`;
}

/**
 * The SQL condition under which the `conditions.source` row aliased `source`
 * is withheld from `exit`; null, so neither, for a row an outer join left out.
 */
export const withheldFrom = (source: string, exit: SourceExit): string =>
  `${source}.withheld @> '{${exit}}'::text[]`;

/** The exits a stored record of a source can take, and what each is for a record made out of its data. */
const DERIVED_EXIT = { read: "derive", share: "share_derived", copy: "share_derived" } as const;
export type RecordExit = keyof typeof DERIVED_EXIT;

/** The exits what was received from peers can take. */
export type ReceivedExit = {
  [E in SourceExit]: (typeof SOURCE_EXITS)[E] extends { received: GrantedUse } ? E : never;
}[SourceExit];

/** The use a grant has to be for to let what came under it take `exit`. */
export const grantedUse = (exit: ReceivedExit): GrantedUse => SOURCE_EXITS[exit].received;

/**
 * The SQL condition under which what a received record states of its own rights
 * lets it be worked into a product that takes `exit`. Its publisher's word on
 * deriving travels with every record (`provenance.attribution.rights`), and this
 * instance's catalogue need not know the source.
 */
export const receivedMayDerive = (provenance: string, exit: "derive" | "share_derived"): string => {
  const stated = `${provenance} #>> '{attribution,rights,derived_redistribution}'`;
  return exit === "derive" ? `${stated} IS DISTINCT FROM 'no'` : `${stated} = 'yes'`;
};

/**
 * Whether a record of a source that `withheld` closes exits to may not take
 * `exit`. One this instance worked out of the source's data (`origin`
 * `derived`, as congestion from a speed) is a product of it besides.
 */
export const recordWithheld = (
  withheld: readonly SourceExit[],
  origin: unknown,
  exit: RecordExit,
): boolean =>
  withheld.includes(exit) || (origin === "derived" && withheld.includes(DERIVED_EXIT[exit]));

/** {@link recordWithheld} in SQL, of a record whose origin is the expression `origin`. */
export const recordWithheldFrom = (source: string, origin: string, exit: RecordExit): string =>
  `(${withheldFrom(source, exit)}
    OR (${origin} = 'derived' AND ${withheldFrom(source, DERIVED_EXIT[exit])}))`;

// Check the pending set once per query. In the rights anti-join PostgreSQL
// estimates almost every source has a pending removal before ANALYZE. It
// then sorts a whole feed or materializes its features for a small page.
const currentSource = (id: string, allowed: string) =>
  `((${id} IN (SELECT id FROM conditions.source WHERE pending_removal IS NOT NULL)) IS NOT TRUE
    AND ${allowed})`;

/**
 * The SQL condition under which `id` (an expression) names no source withheld
 * from `exit`. A source the catalogue does not know, the crowd's for one, is
 * withheld from nothing. Current readers also wait for a committed removal
 * to finish. Internal derivations, including re-fusion during removal, still
 * need the retained rows.
 */
export const noneWithheld = (id: string, exit: SourceExit, current = false): string => {
  const allowed = `NOT EXISTS (SELECT 1 FROM conditions.source scope_source
                    WHERE scope_source.id = ${id} AND ${withheldFrom("scope_source", exit)})`;
  return current ? currentSource(id, allowed) : allowed;
};

/** {@link noneWithheld} of every source in `ids`, an expression for an array of them. */
export const noneOfWithheld = (ids: string, exit: SourceExit): string =>
  `NOT EXISTS (SELECT 1 FROM conditions.source scope_source
                WHERE scope_source.id = ANY(${ids})
                  AND (scope_source.pending_removal IS NOT NULL OR ${withheldFrom("scope_source", exit)}))`;

/** The SQL condition under which the row aliased `t` of a class table, or of its received relation, may take `exit`. */
export const recordMayTake = (t: string, exit: RecordExit): string =>
  currentSource(
    `${t}.source_id`,
    `NOT EXISTS (SELECT 1 FROM conditions.source scope_source
                  WHERE scope_source.id = ${t}.source_id
                    AND ${recordWithheldFrom("scope_source", `${t}.origin`, exit)})`,
  );
