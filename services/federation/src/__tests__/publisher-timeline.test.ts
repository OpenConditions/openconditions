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
    { cadence = 120, shown = false }: { cadence?: number; shown?: boolean } = {},
  ) => {
    const timeline = new PublisherTimeline(A, SELECTED);
    timeline.polled(ROADS, at(0), cadence, { situations });
    timeline.shows(ROADS, shown);
    return { timeline, now: ms(now), verdict: timeline.judge(ROADS, ms(now)) };
  };

  // What is not shown yet needs every renewal in time. What is shown already needs less.
  it.each<[string, Rec[], number, string, string]>([
    ["nothing ends before the next poll", [incident("one")], 0, "held", "held"],
    ["a renewal is due a minute and more after it", [incident("one", 181)], 0, "held", "held"],
    ["a renewal is due within a minute of it", [incident("one", 180)], 0, "strained", "strained"],
    ["a renewal is due a second after it", [incident("one", 121)], 0, "strained", "strained"],
    ["a renewal is due before any poll", [incident("one", 120)], 0, "strained", "held"],
    ["it ends for good before it", [incident("one", 100, { end: 90 })], 0, "held", "held"],
    ["it ends for good after it", [incident("one", 170, { end: 170 })], 0, "held", "held"],
    ["it lapsed already", [incident("one", 100), incident("two")], 100, "held", "held"],
    [
      "one of another kind is due",
      [incident("one", 170, { kind: "roadworks" })],
      0,
      "held",
      "held",
    ],
    ["one of another place is due", [incident("one", 170, { place: [6, 51] })], 0, "held", "held"],
    ["the poll is overdue with time to spare", [incident("one", 600)], 524, "held", "held"],
    ["the poll is overdue and time is short", [incident("one", 600)], 525, "strained", "held"],
    ["the poll is overdue and no time is left", [incident("one", 600)], 599, "strained", "held"],
    ["nobody has polled for most of an hour", [incident("one")], 3524, "held", "held"],
    ["nothing is confirmed much longer", [incident("one")], 3525, "strained", "strained"],
    ["nobody has polled for an hour", [incident("one")], 3600, "lapsed", "lapsed"],
  ])("when %s", (_what, situations, now, before, shown) => {
    expect(judged(situations, now).verdict.kind).toBe(before);
    expect(judged(situations, now, { shown: true }).verdict.kind).toBe(shown);
  });

  it("is no matter of a check every four minutes of a source polled once an hour", () => {
    // Confirmed for two hours. Overdue after one, and checked at least every 240 s.
    for (const shown of [true, false]) {
      expect(judged([incident("one")], 7200 - 286, { cadence: 3600, shown }).verdict.kind).toBe(
        "held",
      );
      expect(judged([incident("one")], 7200 - 285, { cadence: 3600, shown }).verdict.kind).toBe(
        "strained",
      );
    }
  });

  it("names the deadline, the record and the poll that comes too late", () => {
    for (const shown of [true, false])
      expect(judged([incident("one", 170), incident("two", 175)], 0, { shown }).verdict).toEqual({
        kind: "strained",
        deadline: ms(170),
        because: `oc:situation:${ROADS}:one has to be renewed`,
        next: ms(120),
      });
  });

  it("is no excuse that a record it shows was not renewed, by the source or to it", () => {
    const unjustified = (timeline: PublisherTimeline, now: number) => {
      expect(timeline.judge(ROADS, ms(now))).toEqual({ kind: "held" });
      expect(timeline.refusal(ROADS, ms(now), released)).toMatchObject({
        refused: true,
        wrong: [expect.stringMatching(/to be shown, and refused \(released\)/)],
      });
      expect(timeline.refusal(ROADS, ms(now), held)).toEqual({ refused: false, wrong: [] });
    };
    // The source is late. The first is due at 300, and nobody has renewed it at 299 or at 301.
    const late = judged([incident("one", 300), incident("two")], 0, { shown: true }).timeline;
    unjustified(late, 299);
    unjustified(late, 301);
    // All it may lose then is that one, at its own deadline and not before.
    const there = [published(incident("two"))];
    const here = [shown(there[0]!, 3600)];
    const compare = (seconds: number) =>
      late.compare(
        ROADS,
        "situation",
        { at: ms(seconds), now: ms(seconds), refused: false },
        there,
        here,
      );
    expect(compare(300)).toEqual([]);
    expect(compare(299).join()).toMatch(/one at .+ does not show it/);
    here.pop();
    expect(compare(301).join()).toMatch(/two at .+: not shown/);
    // Due at 181, renewed at 120 until 420. The subscriber was away, and is back at 146 or at 200.
    for (const back of [146, 200]) {
      const { timeline } = judged([incident("one", 181), incident("two")], 0, { shown: true });
      timeline.polled(ROADS, at(120), 120, { situations: [incident("one", 420), incident("two")] });
      unjustified(timeline, back);
    }
  });

  it("may begin anew only after something that makes it", () => {
    const due = [incident("one", 600)];
    const kind = (act: (timeline: PublisherTimeline) => void) => {
      const { timeline, now } = judged(due, 530, { shown: true });
      act(timeline);
      return timeline.judge(ROADS, now).kind;
    };
    expect(kind(() => undefined)).toBe("held");
    expect(kind((t) => t.acted(ms(530)))).toBe("held");
    expect(kind((t) => t.acted(ms(3550)))).toBe("strained");
    expect(kind((t) => t.readAnew(PARKING))).toBe("held");
    expect(kind((t) => t.readAnew())).toBe("strained");
    // It had the first, and cannot tell what went with one it never had.
    expect(kind((t) => t.erased(ROADS, `oc:situation:${ROADS}:unknown`))).toBe("strained");
    expect(
      kind((t) => {
        t.denied(ROADS, "restricted");
        t.denied(ROADS, undefined);
      }),
    ).toBe("strained");
    const { timeline } = judged([...due, incident("two")], 0, { shown: true });
    timeline.erased(ROADS, `oc:situation:${ROADS}:two`);
    expect(timeline.judge(ROADS, ms(530)).kind).toBe("held");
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
    // Nothing is held of it any more, and the log still says why. Without that, nobody knows.
    expect(wrong({ state: undefined, reason: undefined })).toBe("");
    expect(wrong({ state: undefined, reason: undefined, log: [] })).toMatch(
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
