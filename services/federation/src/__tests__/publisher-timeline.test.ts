import { describe, expect, it } from "vitest";
import {
  PublisherTimeline,
  type RecordClass,
  type Selected,
  type Standing,
} from "./publisher-timeline.js";

/**
 * Whether the timeline would notice a subscriber that is wrong. Both sides are
 * simulated here, from the drafts and with limits written out as numbers, and
 * one mistake is made at a time. No database and no code of either service.
 */
type Rec = Record<string, unknown>;
const A = "a.example.org";
const ROADS = "nl-ndw-events";
const PARKING = "de-parking";
const START = Date.parse("2026-10-01T10:00:00.000Z");
const ms = (seconds: number) => START + seconds * 1000;
const at = (seconds: number) => new Date(ms(seconds)).toISOString();

const SELECTED: Selected[] = [
  {
    source: ROADS,
    coverage: { situation: "events" },
    kinds: ["incident"],
    area: [4.7, 52.2, 5.1, 52.5],
  },
  {
    source: PARKING,
    coverage: { offer: "current", observation: "current" },
    properties: ["parking.available"],
  },
];

const provenance = (sourceId: string, recordId: string) => ({
  origin: "feed",
  sourceId,
  recordId,
  attribution: { provider: "Test publisher", license: "CC0-1.0" },
});
const incident = (
  local: string,
  until?: number,
  {
    place = [4.9, 52.37],
    kind = "incident",
    end,
  }: { place?: number[]; kind?: string; end?: number } = {},
): Rec => ({
  id: `oc:situation:${ROADS}:${local}`,
  class: "situation",
  kind,
  headline: [{ lang: "en", text: local }],
  severity: { label: "moderate", source: "derived" },
  validity: { status: "active", ...(end === undefined ? {} : { end: at(end) }) },
  location: { geometry: { type: "Point", coordinates: place } },
  provenance: provenance(ROADS, local),
  freshness: { fetchedAt: at(0), ...(until === undefined ? {} : { expiresAt: at(until) }) },
});
const spaces = (local: string, value: number): Rec => ({
  id: `oc:observation:${PARKING}:${local}`,
  class: "observation",
  kind: "observation",
  property: "parking.available",
  subject: { kind: "feature", featureId: `oc:feature:${PARKING}:${local}` },
  result: { type: "count", value },
  location: { geometry: { type: "Point", coordinates: [8.4, 49] } },
  provenance: provenance(PARKING, local),
  freshness: { fetchedAt: at(0) },
});

/** What the publisher answers of a record, and what a subscriber that got it at `received` does. */
const published = (draft: Rec, over: Rec = {}): Rec => ({
  ...draft,
  provenance: { ...(draft["provenance"] as Rec), instanceId: A },
  ...over,
});
const shown = (record: Rec, until: number, received = 0, over: Rec = {}): Rec => ({
  ...record,
  freshness: { ...(record["freshness"] as Rec), expiresAt: at(until) },
  provenance: {
    ...(record["provenance"] as Rec),
    originChain: [{ instanceId: A, viaPeer: A, receivedAt: at(received) }],
  },
  ...over,
});
const held: Standing = { state: "current", reason: undefined, log: [] };
const released: Standing = {
  state: "closed",
  reason: "released",
  log: [
    `warn: ${ROADS} of ${A} was released because its confirmation deadline cannot survive one lost answer`,
  ],
};

describe("one member is lost, kept too long or dated wrongly", () => {
  // Polled at 0 and at 120. The first is renewed at the second poll, from 600 to 1200.
  function renewed() {
    const timeline = new PublisherTimeline(A, SELECTED);
    timeline.polled(ROADS, at(0), 120, { situations: [incident("one", 600), incident("two")] });
    timeline.polled(ROADS, at(120), 120, { situations: [incident("one", 1200), incident("two")] });
    const there = [published(incident("one", 1200)), published(incident("two"))];
    // The records of a poll at 120 last an hour: until 3720.
    const here = [shown(there[0]!, 1200), shown(there[1]!, 3720)];
    return { timeline, there, here };
  }
  const compare = (
    change: (sides: { there: Rec[]; here: Rec[] }) => void = () => undefined,
    later = 130,
    refused = false,
  ) => {
    const { timeline, there, here } = renewed();
    change({ there, here });
    return timeline
      .compare(ROADS, "situation", { at: ms(later), now: ms(130), refused }, there, here)
      .join("\n");
  };

  it("says nothing of a subscriber that is right, at any instant", () => {
    expect(compare()).toBe("");
    const without = ({ there, here }: { there: Rec[]; here: Rec[] }) => {
      there.shift();
      here.shift();
    };
    expect(compare(undefined, 1199)).toBe("");
    expect(compare(without, 1200)).toBe("");
    expect(
      compare(({ there, here }) => {
        there.length = 0;
        here.length = 0;
      }, 3720),
    ).toBe("");
    expect(renewed().timeline.turns(ROADS, ms(130))).toEqual([
      ms(1200) - 1,
      ms(1200),
      ms(3720) - 1,
      ms(3720),
    ]);
  });

  it.each<[string, (sides: { there: Rec[]; here: Rec[] }) => void, RegExp]>([
    ["a membership is gone", ({ here }) => void here.pop(), /two at .+: not shown/],
    [
      "its renewal is gone",
      ({ there, here }) => void here.splice(0, 1, shown(there[0]!, 600)),
      /one at .+: ends 2026-10-01T10:20:00.000Z and is shown until 2026-10-01T10:10:00.000Z/,
    ],
    [
      "the poll is dated as the one before",
      ({ there, here }) => void here.splice(1, 1, shown(there[1]!, 3600)),
      /two at .+: ends 2026-10-01T11:02:00.000Z and is shown until 2026-10-01T11:00:00.000Z/,
    ],
    [
      "the poll is dated ten seconds late",
      ({ there, here }) => void here.splice(1, 1, shown(there[1]!, 3730)),
      /two at .+: ends .+ and is shown until 2026-10-01T11:02:10.000Z/,
    ],
    [
      "both lose the same record",
      ({ there, here }) => {
        there.pop();
        here.pop();
      },
      /two at .+: the publisher reported it and does not show it/,
    ],
    [
      "both keep one that was never reported",
      ({ there, here }) => {
        there.push(published(incident("three")));
        here.push(shown(there.at(-1)!, 3720));
      },
      /three at .+: the publisher shows it and did not report it/,
    ],
    [
      "both change what it says",
      ({ there, here }) => {
        there[1] = published(incident("two", undefined, { place: [4.8, 52.37] }));
        here[1] = shown(there[1], 3720);
      },
      /two at .+: the publisher was told .+4\.9.+ and says .+4\.8/,
    ],
    [
      "a body differs in something a draft does not have",
      ({ there, here }) => void here.splice(1, 1, shown(there[1]!, 3720, 0, { revision: 7 })),
      /two at .+: published as .+, shown as .+"revision":7/,
    ],
    [
      "the receipt names another peer",
      ({ here }) => {
        const provenance = here[1]!["provenance"] as { originChain: Rec[] };
        provenance.originChain[0]!["viaPeer"] = "c.example.org";
      },
      /two at .+: came from a\.example\.org by itself, and says .+c\.example\.org/,
    ],
    [
      "the receipt is from the future",
      ({ there, here }) => void here.splice(1, 1, shown(there[1]!, 3720, 131)),
      /two at .+: was first said .+, and received 2026-10-01T10:02:11.000Z/,
    ],
    [
      "the receipt is older than the record",
      ({ there, here }) => void here.splice(1, 1, shown(there[1]!, 3720, -1)),
      /two at .+: was first said 2026-10-01T10:00:00.000Z, and received 2026-10-01T09:59:59.000Z/,
    ],
    ["one is shown twice", ({ here }) => void here.push(here[0]!), /one at .+: .+ shows it twice/],
  ])("%s", (_what, change, says) => {
    expect(compare(change)).toMatch(says);
  });

  it("does not take part of a refused source", () => {
    expect(compare(({ here }) => void here.pop(), 130, true)).toMatch(
      /one at .+: shown although the source is refused/,
    );
    expect(compare(({ here }) => void here.splice(0), 130, true)).toBe("");
  });

  it("holds what ends by itself to its last millisecond", () => {
    expect(compare(({ here }) => void here.shift(), 1199.999)).toMatch(/one at .+: not shown/);
    expect(compare(({ there }) => void there.shift(), 1200)).toMatch(
      /one at .+: shown, and not published/,
    );
  });
});

it("holds a state to the last poll's readings, by its validity too", () => {
  const timeline = new PublisherTimeline(A, SELECTED);
  timeline.polled(PARKING, at(0), 120, { observations: [spaces("one", 9), spaces("two", 4)] });
  const there = [spaces("one", 9), spaces("two", 4)].map((r) =>
    published(r, { validUntil: at(1800) }),
  );
  const here = there.map((r) => shown(r, 1800));
  const compare = () =>
    timeline
      .compare(PARKING, "observation", { at: ms(0), now: ms(0), refused: false }, there, here)
      .join("\n");
  expect(compare()).toBe("");
  here[0] = shown(there[0]!, 1800, 0, { validUntil: at(1920) });
  expect(compare()).toMatch(/one parking\.available at .+: is shown as valid until/);
  here[0] = shown(there[0]!, 1800);
  // A poll that leaves one out may have been cut off, so the publisher may keep it, and both agree.
  timeline.polled(PARKING, at(0), 120, { observations: [spaces("one", 9)] });
  expect(compare()).toBe("");
  there.push(published(spaces("three", 1), { validUntil: at(1800) }));
  here.push(shown(there[2]!, 1800));
  expect(compare()).toMatch(/three .+ did not report it/);
});

describe("a source is refused", () => {
  const judged = (
    situations: Rec[],
    now: number,
    { cadence = 120, polled = 0 }: { cadence?: number; polled?: number } = {},
  ) => {
    const timeline = new PublisherTimeline(A, SELECTED);
    timeline.polled(ROADS, at(polled), cadence, { situations });
    return { timeline, now: ms(now), verdict: timeline.judge(ROADS, ms(now)) };
  };

  it.each<[string, Rec[], number, string]>([
    ["nothing ends before the next poll", [incident("one")], 0, "held"],
    ["a renewal is due a minute and more after it", [incident("one", 181)], 0, "held"],
    ["a renewal is due within a minute of it", [incident("one", 180)], 0, "strained"],
    ["a renewal is due before it", [incident("one", 100)], 0, "strained"],
    ["it ends for good before it", [incident("one", 100, { end: 90 })], 0, "held"],
    ["it lapsed already", [incident("one", 100), incident("two")], 100, "held"],
    ["one of another kind is due", [incident("one", 100, { kind: "roadworks" })], 0, "held"],
    ["one of another place is due", [incident("one", 100, { place: [6, 51] })], 0, "held"],
    ["the poll is overdue with time to spare", [incident("one", 600)], 524, "held"],
    ["the poll is overdue and time is short", [incident("one", 600)], 525, "strained"],
    ["nobody has polled for most of an hour", [incident("one")], 3530, "strained"],
    ["nobody has polled for an hour", [incident("one")], 3600, "lapsed"],
  ])("when %s", (_what, situations, now, kind) => {
    expect(judged(situations, now).verdict.kind).toBe(kind);
  });

  it("names the deadline, the record and the poll that comes too late", () => {
    expect(judged([incident("one", 170), incident("two", 175)], 0).verdict).toEqual({
      kind: "strained",
      deadline: ms(170),
      because: `oc:situation:${ROADS}:one has to be renewed`,
      next: ms(120),
    });
  });

  it("is no excuse that a member it had before was not renewed in time", () => {
    // Due at 180, renewed at 120 until 420. The subscriber was away, and is back at 146 or at 181.
    for (const back of [146, 181]) {
      const timeline = new PublisherTimeline(A, SELECTED);
      timeline.polled(ROADS, at(0), 120, { situations: [incident("one", 180), incident("two")] });
      timeline.polled(ROADS, at(120), 120, { situations: [incident("one", 420), incident("two")] });
      expect(timeline.judge(ROADS, ms(back))).toEqual({ kind: "held" });
      expect(timeline.refusal(ROADS, ms(back), released)).toMatchObject({
        refused: true,
        wrong: [expect.stringMatching(/to be shown, and refused \(released\)/)],
      });
      expect(timeline.refusal(ROADS, ms(back), held)).toEqual({ refused: false, wrong: [] });
    }
    // Nor that one it still has lapsed, or was erased.
    const gone = judged([incident("one", 180), incident("two")], 181);
    expect(gone.timeline.refusal(ROADS, gone.now, released).wrong).toHaveLength(1);
    const erased = judged([incident("one", 180), incident("two")], 0);
    expect(erased.timeline.judge(ROADS, erased.now).kind).toBe("strained");
    erased.timeline.erased(ROADS, `oc:situation:${ROADS}:one`);
    expect(erased.timeline.judge(ROADS, erased.now).kind).toBe("held");
  });

  it("is justified for as long as the reason lasts, and has to be told", () => {
    const { timeline, now } = judged([incident("one", 170), incident("two")], 0);
    expect(timeline.refusal(ROADS, now, released)).toEqual({ refused: true, wrong: [] });
    expect(timeline.refusal(ROADS, now, held)).toEqual({ refused: false, wrong: [] });
    const wrong = (standing: Partial<Standing>) =>
      timeline.refusal(ROADS, now, { ...released, ...standing }).wrong.join("\n");
    expect(wrong({ log: [] })).toMatch(/without telling the operator/);
    expect(wrong({ log: [`warn: ${PARKING} of ${A} was released because`] })).toMatch(
      /without telling the operator/,
    );
    expect(wrong({ reason: "paced" })).toMatch(/for another reason \(paced\)/);
    timeline.polled(ROADS, at(120), 120, { situations: [incident("one", 420), incident("two")] });
    expect(timeline.refusal(ROADS, ms(120), released).wrong).toHaveLength(1);
  });

  it("is the publisher's to decide, and then nothing is left", () => {
    const { timeline, now } = judged([incident("one")], 0);
    timeline.denied(ROADS, "restricted");
    expect(timeline.judge(ROADS, now)).toEqual({ kind: "denied", because: "restricted" });
    expect(timeline.refusal(ROADS, now, held).wrong).toHaveLength(1);
    expect(
      timeline.refusal(ROADS, now, { ...released, reason: "withdrawn", log: [] }).wrong,
    ).toEqual([]);
    expect(timeline.expected(ROADS, "situation" satisfies RecordClass, now)).toEqual([]);
    timeline.denied(ROADS, undefined);
    expect(timeline.judge(ROADS, now).kind).toBe("held");
  });
});
