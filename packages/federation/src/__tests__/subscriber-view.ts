/**
 * What a reader of a subscriber sees, and where it is not what the independent
 * subscriber expects. Nothing is left out of the comparison: whole bodies with
 * their credit, positions and versions, the deadline a record came with beside
 * the one it ends at, who it is from and when it arrived. It needs no database,
 * so that the comparison itself can be tested with a wrong subscriber.
 */
import type { ExpectedEvent, ExpectedRecord, Json, Subscriber } from "./independent-consumer.js";

interface SeenRecord extends Omit<ExpectedRecord, "origin" | "receivedAt"> {
  /** As a reader is given it. */
  shown: Json;
}
export interface SeenEvent extends Omit<ExpectedEvent, "receivedAt"> {
  receivedAt: string;
}
export interface Seen {
  records: SeenRecord[];
  events: SeenEvent[];
  gaps: Json[];
}
export interface Expected {
  records: ExpectedRecord[];
  events: ExpectedEvent[];
  gaps: Json[];
}

export const expectedOf = (subscriber: Subscriber, now: string, use = "display"): Expected => ({
  records: subscriber.records(now, use),
  events: subscriber.events(now, use),
  gaps: subscriber.gaps(now, use),
});

const isObject = (value: unknown): value is Json => value !== null && typeof value === "object";
const said = (value: unknown) => (value === undefined ? "nothing" : JSON.stringify(value));

/** Every path at which two JSON values differ. */
function unlike(expected: unknown, seen: unknown, path: string): string[] {
  if (Object.is(expected, seen)) return [];
  if (!isObject(expected) || !isObject(seen) || Array.isArray(expected) !== Array.isArray(seen))
    return [`${path}: expected ${said(expected)}, saw ${said(seen)}`];
  return [...new Set([...Object.keys(expected), ...Object.keys(seen)])].flatMap((name) =>
    unlike(expected[name], seen[name], `${path}.${name}`),
  );
}

/** A body the subscriber took a relation out of has no hash it came with. What the other makes of it is its own. */
const unhashed = (expected: Json | null, seen: Json | null): Json | null => {
  if (expected === null || seen === null || "contentHash" in expected) return seen;
  const { contentHash: _own, ...rest } = seen;
  return rest;
};

/** Pairs what has the same name. Neither side may have anything the other has not, or have it twice. */
function paired<E, S>(
  expected: readonly E[],
  seen: readonly S[],
  name: (one: E | S) => string,
  compare: (expected: E, seen: S, name: string) => string[],
): string[] {
  const left = new Map<string, S[]>();
  for (const one of seen) left.set(name(one), [...(left.get(name(one)) ?? []), one]);
  const differences = expected.flatMap((one) => {
    const match = left.get(name(one))?.shift();
    return match === undefined ? [`${name(one)}: not seen`] : compare(one, match, name(one));
  });
  return [
    ...differences,
    ...[...left].flatMap(([one, rest]) => rest.map(() => `${one}: not expected`)),
  ];
}

const sameInstant = (a: unknown, b: unknown) =>
  typeof a === "string" && typeof b === "string" && Date.parse(a) === Date.parse(b);

/** A reader is given the record with a receipt and the deadline it really has, and nothing else changed. */
function shownOf(expected: ExpectedRecord, shown: Json, name: string): string[] {
  const { raw, until, origin, receivedAt } = expected;
  const { originChain, ...provenance } = shown["provenance"] ?? {};
  const { expiresAt, ...freshness } = shown["freshness"] ?? {};
  const { expiresAt: _stated, ...statedFreshness } = raw["freshness"];
  const { validUntil, ...rest } = unhashed(raw, shown) as Json;
  const { validUntil: statedValidity, ...statedRest } = raw;
  const receipt = originChain?.[0];
  // A state that stands for as long as its source is polled says until when.
  const polled =
    statedValidity === undefined && raw["class"] === "observation" && validUntil !== undefined;
  return [
    ...unlike(
      { ...statedRest, freshness: statedFreshness, provenance: raw["provenance"] },
      { ...rest, freshness, provenance },
      `${name} shown`,
    ),
    ...(sameInstant(expiresAt, until)
      ? []
      : [`${name} shown.freshness.expiresAt: expected ${until}, saw ${said(expiresAt)}`]),
    ...(polled
      ? sameInstant(validUntil, until)
        ? []
        : [`${name} shown.validUntil: expected ${until}, saw ${said(validUntil)}`]
      : unlike(statedValidity, validUntil, `${name} shown.validUntil`)),
    ...unlike(
      [{ instanceId: origin, viaPeer: origin, receivedAt: receipt?.receivedAt }],
      originChain,
      `${name} receipt`,
    ),
    ...(receivedAt.some((at) => sameInstant(at, receipt?.receivedAt))
      ? []
      : [`${name} receipt: nothing like it arrived at ${said(receipt?.receivedAt)}`]),
  ];
}

const gapName = (gap: Json) =>
  `gap ${gap["reason"]} ${gap["class"] ?? ""} after ${gap["after"].version}.${gap["after"].ordinal}`;

/** Where the two differ, in words; nothing when they agree. */
export function differences(expected: Expected, seen: Seen): string[] {
  return [
    ...paired(
      expected.records,
      seen.records,
      (r) => `${r.source} ${r.id}`,
      (want, { shown, ...got }, name) => {
        const { origin: _origin, receivedAt: _receivedAt, ...stated } = want;
        return [
          ...unlike(stated, { ...got, raw: unhashed(want.raw, got.raw) }, name),
          ...shownOf(want, shown, name),
        ];
      },
    ),
    ...paired(
      expected.events,
      seen.events,
      (e) => `event ${e.version}.${e.ordinal}`,
      ({ receivedAt: arrivals, ...want }, { receivedAt, ...got }, name) => [
        ...unlike(want, { ...got, record: unhashed(want.record, got.record) }, name),
        ...(arrivals.some((at) => sameInstant(at, receivedAt))
          ? []
          : [`${name}: it did not arrive at ${receivedAt}`]),
      ],
    ),
    // The order is part of a history, and pairing alone would not see it.
    ...(seen.events.every(
      (e, i) =>
        i === 0 ||
        e.version > (seen.events[i - 1] as SeenEvent).version ||
        (e.version === (seen.events[i - 1] as SeenEvent).version &&
          e.ordinal >= (seen.events[i - 1] as SeenEvent).ordinal),
    )
      ? []
      : ["the events are not in order"]),
    ...paired(expected.gaps, seen.gaps, gapName, unlike),
  ];
}
