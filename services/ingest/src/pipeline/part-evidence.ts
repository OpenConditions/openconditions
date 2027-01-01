/** What a source states, each part with a deadline of its own (`conditions.source_evidence`). */
export const PARTS = ["readings", "offers", "records"] as const;
export type Part = (typeof PARTS)[number];

/**
 * Which of the endpoints each part is read from a poll accepted; null for none
 * of them. A part without endpoints of its own has no entry: it shares the poll.
 */
export type PartsAnswered = {
  readonly [P in Part]?: Readonly<Record<string, boolean>> | null | undefined;
};

/** When an answer was accepted, and the timing its attempt was admitted with. */
export interface Acceptance {
  at: string;
  /** The interval its deadline is counted by: the shortest for readings, else the slowest. */
  intervalSec: number;
  /** The freshness window, which only readings have. */
  windowSec?: number;
}

/** The endpoints of a part that were accepted apart, by part and endpoint. */
export type AcceptedInputs = Partial<Record<Part, Record<string, Acceptance>>>;

/** The shortest time each part stands, as `conditions.source_evidence` counts it. */
const LEAST_SEC: Record<Part, number> = { readings: 1800, offers: 3600, records: 3600 };

export const standsSec = (part: Part, { intervalSec }: Pick<Acceptance, "intervalSec">): number =>
  Math.max(LEAST_SEC[part], 2 * intervalSec);

/**
 * What becomes of a part with an accepted poll: all of it came with the poll
 * (`shared`), nothing of it did (`held`), or its endpoints were accepted at
 * different polls and stand together (`joined`).
 */
export type PartChange =
  | { kind: "shared" }
  | { kind: "held"; inputs?: Record<string, Acceptance> }
  | { kind: "joined"; evidence: Acceptance; inputs: Record<string, Acceptance> };

/**
 * Joins the endpoints a poll accepted to the others' last acceptances. An
 * endpoint without one of its own goes by `whole`, what the part was last
 * accepted with. The part is as old as its oldest endpoint and lapses with the
 * first that does. While one endpoint was never accepted the part stays as it
 * was, and the others are noted for when it is.
 */
export function joinPart(
  part: Part,
  answered: PartsAnswered[Part],
  current: Acceptance,
  whole: Acceptance | undefined,
  inputs: Readonly<Record<string, Acceptance>> = {},
): PartChange {
  if (answered === undefined) return { kind: "shared" };
  const roles = Object.entries(answered ?? {});
  if (!roles.some(([, accepted]) => accepted)) return { kind: "held" };
  if (roles.every(([, accepted]) => accepted)) return { kind: "shared" };
  const next: Record<string, Acceptance> = {};
  for (const [role, accepted] of roles) {
    const last = accepted ? current : (inputs[role] ?? whole);
    if (last !== undefined) next[role] = last;
  }
  const all = Object.values(next);
  if (all.length < roles.length) return { kind: "held", inputs: next };
  return { kind: "joined", evidence: joined(part, all), inputs: next };
}

/** One acceptance that is as old as the oldest of `all` and ends with the first of them to end. */
function joined(part: Part, all: readonly Acceptance[]): Acceptance {
  const startOf = ({ at }: Acceptance) => Date.parse(at);
  const oldest = all.reduce((a, b) => (startOf(b) < startOf(a) ? b : a));
  const start = startOf(oldest);
  const left = (endOf: (a: Acceptance) => number) =>
    Math.min(...all.map((a) => Math.floor((startOf(a) - start) / 1000) + endOf(a)));
  const stands = left((a) => standsSec(part, a));
  const windows = all.flatMap(({ windowSec }) => windowSec ?? []);
  return {
    at: oldest.at,
    intervalSec: stands === standsSec(part, oldest) ? oldest.intervalSec : Math.floor(stands / 2),
    ...(windows.length === all.length ? { windowSec: left((a) => a.windowSec ?? 0) } : {}),
  };
}
