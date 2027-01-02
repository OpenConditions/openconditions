import type { CatalogFeed } from "@openconditions/ingest-framework";
import {
  acceptedWhole,
  confirmingRoles,
  endpointsOf,
  liveRoles,
  PARTS,
  type Part,
  vouchingRoles,
} from "./roles.js";
import { type RoleState, retainedAt } from "./run-types.js";
import type { SourceStatusUpdate } from "./source-status.js";

/** What a poll heard from the endpoints of its source, as its end settles it. */
export interface Heard {
  states: StatesHeard;
  /**
   * They answered whole and the poll could use it: their interval is spent, and the
   * process goes on from what they said.
   */
  answered: readonly string[];
  /** Of these, the ones whose body is the accepted one from now on. */
  bodies: readonly string[];
  /**
   * Those whose whole answer a publication of the poll is made from: they said it now, or
   * it is held from an earlier poll.
   */
  read: readonly string[];
  /** For each part, those of the endpoints it stands by that said it stands. */
  parts: Readonly<Record<Part, readonly string[]>>;
  /**
   * Those that state a part of which not one record could be stored. They are asked for
   * their whole answer next time: "not modified" would confirm what nobody stored.
   */
  refused: readonly string[];
  /**
   * The parts one of whose endpoints gave an answer that no poll has accepted yet, and that
   * this one did not read: what the others say of such a part tells nothing of that answer.
   */
  waiting: readonly Part[];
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
 * is counted from, while that is held. Where nothing gives live states apart and nothing
 * is published, each endpoint confirms its own word. Of a part that was `refused` whole
 * nothing is accepted, and of states that were nobody heard. This is the one place that
 * decides it, for the stored account as for the process's memory.
 */
export function heardBy(
  src: CatalogFeed,
  roles: RoleState | undefined,
  replied: readonly string[],
  {
    reads,
    states: told,
    refused = [],
  }: { reads: boolean; states: StatesHeard; refused?: readonly Part[] },
): Heard {
  const states = told === "heard" && refused.includes("readings") ? "missing" : told;
  const endpoints = Object.entries(endpointsOf(src));
  const waiting = Object.entries((reads && roles?.unaccepted) || {});
  const withheld = new Set(
    states !== "withheld"
      ? []
      : acceptedWhole(src)
        ? endpoints.map(([r]) => r)
        : confirmingRoles(src),
  );
  const usable = (role: string) => !withheld.has(role);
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
  const now = states === "heard" || (states === "missing" && !reads && live.length === 0);
  const says = (part: Part) =>
    refused.includes(part) || (part === "readings" && !now)
      ? []
      : vouchingRoles(src, part).filter((role) => speaking.has(role));
  return {
    states,
    answered: [...new Set([...replied, ...waiting.map(([role]) => role)])].filter(usable),
    read: endpoints
      .map(([role]) => role)
      .filter(
        (role) =>
          usable(role) && (speaking.has(role) || (reads && roles?.payloads[role] !== undefined)),
      ),
    bodies: waiting.flatMap(([role, { confirmed }]) => (confirmed || !usable(role) ? [] : [role])),
    parts: { readings: says("readings"), offers: says("offers"), records: says("records") },
    refused: [...new Set(refused.flatMap((part) => vouchingRoles(src, part)))],
    waiting: reads
      ? []
      : PARTS.filter((part) =>
          vouchingRoles(src, part).some((role) => roles?.unaccepted[role] !== undefined),
        ),
  };
}

/** What a poll heard whose endpoints are read as one answer: all of them, in every part. */
export const heardWhole = (
  src: CatalogFeed,
  states: StatesHeard = "heard",
  refused: readonly Part[] = [],
): Heard =>
  heardBy(src, undefined, Object.keys(endpointsOf(src)), { reads: false, states, refused });

/** The same where nothing of it is accepted: it was answered, and no part stands for longer. */
export const answeredOnly = (heard: Heard): Heard => ({
  ...heard,
  parts: { readings: [], offers: [], records: [] },
});

/** Whether a poll that published nothing could use what it was answered. */
export const usedAnswers = ({
  outcome,
  networkValidated,
}: Pick<SourceStatusUpdate, "outcome" | "networkValidated">): boolean =>
  outcome === "validated_unchanged" ||
  outcome === "complete_empty" ||
  // The live states failed, and the answers beside them were confirmed without them.
  (outcome === "failed" && networkValidated === true);
