import type { CatalogFeed } from "@openconditions/ingest-framework";
import { PARTS, type Part } from "./part-evidence.js";
import { acceptedWhole, confirmingRoles, endpointsOf, liveRoles } from "./roles.js";
import { type RoleState, retainedAt } from "./run-types.js";
import type { SourceStatusUpdate } from "./source-status.js";

/** What a poll heard from the endpoints of its source, as its end settles it. */
export interface Heard {
  /**
   * They answered whole and the poll could use it: their interval is spent, and the
   * process goes on from what they said.
   */
  answered: readonly string[];
  /** Of these, the ones whose body is the accepted one from now on. */
  bodies: readonly string[];
  /** For each part, which of the endpoints it stands by said that it stands. */
  parts: Readonly<Record<Part, Readonly<Record<string, boolean>>>>;
}

/**
 * Whether a poll heard how things stand. `missing`: an endpoint that says so failed, or
 * nothing it said could be read, and what was stored of it is left as it is. `withheld`:
 * what it said is not believed yet, so it counts as not answered.
 */
export type StatesHeard = "heard" | "missing" | "withheld";

/**
 * What a poll accepts, each endpoint by itself: of those that `replied` whole, and, where
 * it `reads` what is held, of the slower answers that earlier polls could not accept.
 * Earlier live states say nothing of now. A list of changes speaks for the whole list it
 * is counted from, while that is held. This is the one place that decides it, for the
 * stored account as for the process's memory.
 */
export function heardBy(
  src: CatalogFeed,
  roles: RoleState | undefined,
  replied: readonly string[],
  { reads, states }: { reads: boolean; states: StatesHeard },
): Heard {
  const endpoints = Object.entries(endpointsOf(src));
  const waiting = Object.entries((reads && roles?.unaccepted) || {});
  const refused = new Set(
    states !== "withheld"
      ? []
      : acceptedWhole(src)
        ? endpoints.map(([r]) => r)
        : confirmingRoles(src),
  );
  const usable = (role: string) => !refused.has(role);
  const live = liveRoles(src);
  const speaking = new Set(
    [...replied, ...waiting.map(([role]) => role).filter((role) => !live.includes(role))].filter(
      usable,
    ),
  );
  for (const [role, { base }] of endpoints) {
    if (base && speaking.has(role) && roles && retainedAt(roles, base) !== undefined)
      speaking.add(base);
  }
  return {
    answered: [...new Set([...replied, ...waiting.map(([role]) => role)])].filter(usable),
    bodies: waiting.flatMap(([role, { confirmed }]) => (confirmed || !usable(role) ? [] : [role])),
    parts: Object.fromEntries(
      PARTS.map((part) => [
        part,
        Object.fromEntries(
          endpoints.flatMap(([role, { vouches }]) =>
            vouches.includes(part)
              ? [[role, speaking.has(role) && (part !== "readings" || states === "heard")]]
              : [],
          ),
        ),
      ]),
    ) as Heard["parts"],
  };
}

/** What a poll heard whose endpoints are read as one answer: all of them, in every part. */
export const heardWhole = (src: CatalogFeed): Heard =>
  heardBy(src, undefined, Object.keys(endpointsOf(src)), { reads: false, states: "heard" });

/** Whether a poll that published nothing could use what it was answered. */
export const usedAnswers = ({
  outcome,
  networkValidated,
}: Pick<SourceStatusUpdate, "outcome" | "networkValidated">): boolean =>
  outcome === "validated_unchanged" ||
  outcome === "complete_empty" ||
  // The live states failed, and the answers beside them were confirmed without them.
  (outcome === "failed" && networkValidated === true);
