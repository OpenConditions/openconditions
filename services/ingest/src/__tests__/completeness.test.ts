import type { CompletenessFacts, SlotDescriptor } from "@openconditions/importer-contract";
import { describe, expect, it } from "vitest";
import {
  completeFlowSeries,
  goesOnAs,
  NOTHING_WHOLE,
  shrinkRatioOf,
  wholeOf,
} from "../pipeline/completeness.js";

const slot = (absence?: CompletenessFacts["absence"]): SlotDescriptor => ({
  id: "x",
  family: "x",
  kind: "features",
  products: ["x"],
  modes: ["full"],
  roles: { main: { required: true } },
  ...(absence ? { completeness: { absence } } : {}),
});
const feed = { endpoints: {} } as Parameters<typeof wholeOf>[2]["feed"];
const judged = (
  absence: CompletenessFacts["absence"] | undefined,
  said: Parameters<typeof wholeOf>[1],
  over: Partial<Parameters<typeof wholeOf>[2]> = {},
) => wholeOf(slot(absence), said, { feed, statesComplete: true, ...over });

describe("what ends by being absent", () => {
  const every = (value: boolean | undefined) => ({
    situationsComplete: value,
    featuresComplete: value,
    publication:
      value === undefined
        ? undefined
        : { featuresComplete: value, offersComplete: value, statesComplete: value },
  });
  const whole = { situations: true, features: true, offers: true, states: true };
  const reviewed = { endpoints: { main: { geofa: { qualification: { count: 1, sha256: "a" } } } } };

  it.each([
    ["ends", undefined, whole],
    ["ends", true, whole],
    ["ends", false, NOTHING_WHOLE],
    ["stated", undefined, NOTHING_WHOLE],
    ["stated", true, whole],
    ["stated", false, NOTHING_WHOLE],
    ["kept", undefined, NOTHING_WHOLE],
    ["kept", true, NOTHING_WHOLE],
    ["kept", false, NOTHING_WHOLE],
    // Nothing of a publication nobody reviewed, whatever its reader says.
    ["qualified", undefined, NOTHING_WHOLE],
    ["qualified", true, NOTHING_WHOLE],
    ["qualified", false, NOTHING_WHOLE],
  ] as const)(
    "is, under the policy %s and the statement %s, the same for every class",
    (absence, said, is) => {
      expect(judged(absence, every(said))).toEqual(is);
    },
  );

  it("takes each class under a policy of explicit statements for what is said of it alone", () => {
    expect(judged("stated", { featuresComplete: true })).toEqual({
      ...NOTHING_WHOLE,
      features: true,
    });
    expect(judged("stated", { situationsComplete: true })).toEqual({
      ...NOTHING_WHOLE,
      situations: true,
    });
    const offers = { featuresComplete: false, offersComplete: true, statesComplete: false };
    expect(judged("stated", { publication: offers })).toEqual({ ...NOTHING_WHOLE, offers: true });
  });

  it("is a reviewed publication's only where the feed names the one it was reviewed for", () => {
    const said = { qualification: "reviewed" } as const;
    expect(judged("qualified", said, { feed: reviewed as never })).toEqual(whole);
    expect(judged("qualified", said)).toEqual(NOTHING_WHOLE);
    expect(judged("qualified", { qualification: "census" }, { feed: reviewed as never })).toEqual(
      NOTHING_WHOLE,
    );
    expect(
      judged("qualified", { ...said, featuresComplete: false }, { feed: reviewed as never })
        .features,
    ).toBe(false);
  });

  it("is nothing where the host doubts that the answers came whole, whatever is said", () => {
    const partial = { ...feed, snapshot: { completeness: "partial", csv: true } } as typeof feed;
    for (const absence of ["ends", "stated"] as const) {
      expect(judged(absence, every(true), { incomplete: "2 of 3 URLs" })).toEqual(NOTHING_WHOLE);
      expect(judged(absence, { ...every(true), truncated: true })).toEqual(NOTHING_WHOLE);
      expect(judged(absence, every(true), { feed: partial })).toEqual(NOTHING_WHOLE);
    }
  });

  it("is no state while a role of states has not answered", () => {
    expect(judged("ends", {}, { statesComplete: false })).toEqual({ ...whole, states: false });
  });

  it("is no offer and no state of sites that are not whole, unless the decode says so", () => {
    expect(judged("ends", { featuresComplete: false })).toEqual({
      ...NOTHING_WHOLE,
      situations: true,
    });
    const publication = { featuresComplete: false, offersComplete: true, statesComplete: true };
    expect(judged("ends", { publication })).toEqual({ ...whole, features: false });
    expect(
      judged("ends", {
        featuresComplete: true,
        publication: { ...publication, offersComplete: false },
      }),
    ).toEqual({ ...whole, features: false, offers: false });
  });

  it("is what a format of measurements has to state, which it does not do by default", () => {
    const measured = { ...slot(), kind: "measurements" } as const;
    const acquired = { feed, statesComplete: true };
    expect(wholeOf(measured, {}, acquired).features).toBe(false);
    expect(wholeOf(measured, { featuresComplete: true }, acquired).features).toBe(true);
  });
});

it("uses a reporting site's inventory only when every required answer arrived intact", () => {
  const full = { feed, statesComplete: true };
  expect(completeFlowSeries({}, full)).toBe(true);
  expect(completeFlowSeries({ truncated: true }, full)).toBe(false);
  expect(completeFlowSeries({ featuresComplete: false }, full)).toBe(false);
  expect(
    completeFlowSeries(
      { publication: { featuresComplete: true, statesComplete: false, offersComplete: true } },
      full,
    ),
  ).toBe(false);
  expect(completeFlowSeries({}, { ...full, statesComplete: false })).toBe(false);
  expect(completeFlowSeries({}, { ...full, incomplete: "missing reference" })).toBe(false);
  const partial = { ...feed, snapshot: { completeness: "partial", csv: true } } as typeof feed;
  expect(completeFlowSeries({}, { ...full, feed: partial })).toBe(false);
});

describe("the drop that is held back", () => {
  const table: SlotDescriptor = { ...slot(), completeness: { end: "unmarked" } };

  it("is one to nothing, or to half where a cut answer reads as a shorter one", () => {
    expect(shrinkRatioOf(slot(), {})).toBe(0);
    expect(shrinkRatioOf(table, {})).toBe(0.5);
  });

  it("is what the operator sets where that holds back more", () => {
    const set = (ratio: string) => ({ OPENCONDITIONS_SHRINK_TRIPWIRE_RATIO: ratio });
    expect(shrinkRatioOf(slot(), set("0.1"))).toBe(0.1);
    expect(shrinkRatioOf(table, set("0.1"))).toBe(0.5);
    expect(shrinkRatioOf(table, set("0.8"))).toBe(0.8);
  });
});

/**
 * Answers that are held back confirm each other where each could have followed the other
 * without being doubted.
 */
describe("whether two answers list the same, as it goes on", () => {
  const ids = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => String(from + i));
  const listing = (entries: string[], over: { listed?: number; unread?: number } = {}) => ({
    entries,
    listed: over.listed ?? entries.length,
    unread: over.unread ?? 0,
  });
  const places = { ratio: 0, stable: true, least: 2 };
  const events = { ...places, least: 20 };
  const table = { ...places, ratio: 0.5 };
  const renewed = { ...events, stable: false };
  const both = (...[before, now, rule]: Parameters<typeof goesOnAs>) => {
    const agrees = goesOnAs(before, now, rule);
    // It makes no difference which of the two came first.
    expect(goesOnAs(now, before, rule)).toBe(agrees);
    return agrees;
  };

  it("does where no more than half of its ids change", () => {
    expect(both(listing(ids(0, 40)), listing(ids(0, 40)), places)).toBe(true);
    expect(both(listing(ids(0, 40)), listing(ids(20, 60)), places)).toBe(true);
    expect(both(listing(ids(0, 40)), listing(ids(21, 61)), places)).toBe(false);
    expect(both(listing(ids(0, 40)), listing(ids(40, 80)), events)).toBe(false);
    // So few events come and go by themselves.
    expect(both(listing(ids(0, 19)), listing(ids(19, 38)), events)).toBe(true);
    expect(both(listing(ids(0, 19)), listing(ids(19, 38)), places)).toBe(false);
  });

  it("goes by the count where a cut list reads as a shorter one", () => {
    expect(both(listing(ids(0, 40)), listing(ids(0, 21)), table)).toBe(true);
    expect(both(listing(ids(0, 40)), listing(ids(0, 20)), table)).toBe(false);
    // Of any other an empty list is the only one that says nothing.
    expect(both(listing(ids(0, 40)), listing(ids(0, 5)), places)).toBe(true);
    expect(both(listing(ids(0, 40)), listing([]), places)).toBe(false);
    expect(both(listing([]), listing([]), table)).toBe(true);
  });

  it("goes by the count alone where the publisher renews its ids", () => {
    expect(both(listing(ids(0, 40)), listing(ids(40, 80)), renewed)).toBe(true);
    expect(both(listing(ids(0, 40)), listing([]), renewed)).toBe(false);
    const halved = { ...renewed, ratio: 0.5 };
    expect(both(listing(ids(0, 40)), listing(ids(40, 55)), halved)).toBe(false);
    expect(both(listing(ids(0, 40)), listing(ids(40, 65)), halved)).toBe(true);
  });

  it("counts entries an accounted answer settled, though it has no record of them", () => {
    const over = listing([], { listed: 12 });
    expect(both(over, listing([], { listed: 11 }), places)).toBe(true);
    expect(both(over, listing([]), places)).toBe(false);
  });

  it("holds for lists of which most cannot be read, as long as it stays about as many", () => {
    const unread = (readable: string[], n: number) => listing(readable, { unread: n });
    for (const rule of [places, events, renewed]) {
      expect(both(unread(ids(0, 1), 5), unread(ids(0, 1), 5), rule)).toBe(true);
      expect(both(unread(ids(0, 1), 5), unread(ids(0, 2), 4), rule)).toBe(true);
      // Those that cannot be read now may be the ones that could be.
      expect(both(unread(ids(0, 6), 0), unread(ids(0, 1), 5), rule)).toBe(false);
    }
  });
});
