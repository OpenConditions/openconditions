import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Json, Subscriber } from "./independent-consumer.js";
import { differences, type Expected, expectedOf, type Seen } from "./subscriber-view.js";

/**
 * Whether the comparison would notice a receiver that is wrong. One subscriber
 * follows the exchange vector as it is, and a second one makes one mistake.
 * No receiver of this repository, and no database, is asked.
 */
const vector = JSON.parse(
  readFileSync(new URL("./vectors/exchange.json", import.meta.url), "utf8"),
) as {
  publisher: string;
  subscriber: string;
  selections: Json[];
  steps: { name: string; at: string; request?: Json; answer?: Json; pushed?: Json }[];
};

/** What a reader is given of what a subscriber holds, as an API would say it. */
const seenOf = ({ records, events, gaps }: Expected): Seen =>
  structuredClone({
    records: records.map(({ origin, receivedAt, ...record }) => ({
      ...record,
      shown: {
        ...record.raw,
        freshness: { ...record.raw["freshness"], expiresAt: record.until },
        provenance: {
          ...record.raw["provenance"],
          originChain: [{ instanceId: origin, viaPeer: origin, receivedAt: receivedAt[0] }],
        },
      },
    })),
    events: events.map(({ receivedAt, ...event }) => ({
      ...event,
      receivedAt: receivedAt[0] as string,
    })),
    gaps,
  });

interface Told {
  /** Everything the full comparison says, over the whole conversation. */
  full: string[];
  /** Whether a headline or value, a deadline and the kind of each event tell the two apart. */
  short: boolean;
}

/** Has both follow the vector, the second one through `mistake` and read through `misread`. */
function follow(
  mistake: (answer: Json, step: string) => void = () => undefined,
  misread: (seen: Seen) => void = () => undefined,
): Told {
  let walk = "";
  const make = () =>
    new Subscriber(vector.subscriber, vector.publisher, vector.selections, () => walk);
  const right = make();
  const wrong = make();
  const told: Told = { full: [], short: false };
  for (const { name, at, request, answer, pushed } of vector.steps) {
    walk = request?.["walk"] ?? "";
    for (const one of [right, wrong]) {
      const message = structuredClone((answer ?? pushed) as Json | undefined);
      if (message === undefined) continue;
      if (one === wrong) mistake(message, name);
      if (pushed !== undefined) one.pushed(message, at);
      else one.take(ask(one, request as Json), message, at);
    }
    const seen = seenOf(expectedOf(wrong, at));
    misread(seen);
    told.full.push(...differences(expectedOf(right, at), seen));
    const brief = (one: Subscriber) => JSON.stringify([one.holds(at), one.happenings(at)]);
    told.short ||= brief(right) !== brief(wrong);
  }
  return told;
}

function ask(subscriber: Subscriber, request: Json): Json {
  const source = [...subscriber.grants.values()].find((g) => g.grant === request["grant"])
    ?.selection["source"];
  switch (request["type"]) {
    case "ProductsRequest":
      return subscriber.products();
    case "GrantsRequest":
      return subscriber.askForGrants();
    case "ChecksRequest":
      return subscriber.check();
    case "CurrentRequest":
      return subscriber.page(source);
    case "EventsRequest":
      return subscriber.askForEvents(source);
    default:
      return subscriber.askForErasures(source);
  }
}

const items = (answer: Json): Json[] =>
  (answer["intervals"] ?? []).flatMap((i: Json) => i["items"] as Json[]);
const named = (answer: Json, local: string) =>
  items(answer).filter((item) => item["record"].id.endsWith(`:${local}`));
const history = (answer: Json): Json[] => (answer["type"] === "EventsPage" ? answer["events"] : []);

it("finds nothing to say of a subscriber that makes no mistake", () => {
  expect(follow()).toEqual({ full: [], short: false });
});

describe("a receiver that takes a message wrongly", () => {
  it.each<[string, (answer: Json, step: string) => void, RegExp]>([
    [
      "loses one membership",
      (answer) => {
        for (const interval of answer["intervals"] ?? [])
          interval.items = interval.items.filter((i: Json) => !i["record"].id.endsWith(":moves"));
      },
      /moves: not seen/,
    ],
    [
      "keeps what ended",
      (answer) => {
        for (const interval of answer["intervals"] ?? []) if (interval.ends) interval.ends = [];
      },
      /ends: not expected/,
    ],
    [
      "misses a renewal",
      (answer) => {
        for (const interval of answer["intervals"] ?? [])
          for (const renewal of interval.renewals ?? [])
            if (renewal.expiresAt === "2026-10-01T11:00:00.000Z")
              renewal.expiresAt = "2026-10-01T10:20:00.000Z";
      },
      /until: expected .+, saw/,
    ],
    [
      "dates a poll later than it was",
      (answer) => {
        for (const { evidence } of answer["results"] ?? [])
          if (evidence) evidence.recordsUntil = "2026-10-01T11:30:00.000Z";
      },
      /until: expected .+, saw/,
    ],
  ])("%s", (_what, mistake, says) => {
    const { full } = follow(mistake);
    expect(full.join("\n")).toMatch(says);
  });

  // Each of these leaves the headline, the deadline and the kind of each event as they were.
  it.each<[string, (answer: Json) => void, RegExp]>([
    [
      "keeps another body under the same headline",
      (answer) => {
        for (const { record } of named(answer, "renewed")) record.severity.label = "minor";
      },
      /renewed\.raw\.severity\.label: expected "major", saw "minor"/,
    ],
    [
      "moves a record",
      (answer) => {
        for (const { record } of named(answer, "renewed"))
          record.location.geometry.coordinates = [4.91, 52.37];
      },
      /renewed\.raw\.location\.geometry\.coordinates\.0/,
    ],
    [
      "changes the credit",
      (answer) => {
        for (const { record } of named(answer, "renewed"))
          record.provenance.attribution.provider = "Another";
      },
      /raw\.provenance\.attribution\.provider/,
    ],
    [
      "keeps another version",
      (answer) => {
        if (answer["version"] !== 98) return;
        for (const item of named(answer, "renewed")) item["version"] = 97;
      },
      /renewed\.version: expected 98, saw 97/,
    ],
    [
      "keeps another body in an event",
      (answer) => {
        for (const { record } of history(answer)) if (record) record.severity.label = "minor";
      },
      /event 98\.1\.record\.severity\.label/,
    ],
    [
      "forgets why a record ended",
      (answer) => {
        for (const event of history(answer)) delete event["reason"];
      },
      /event \d+\.\d+\.reason: expected "withdrawn", saw null/,
    ],
    [
      "dates a change by its arrival",
      (answer) => {
        for (const event of history(answer)) event["journalledAt"] = "2026-10-01T10:04:00.000Z";
      },
      /event 98\.1\.journalledAt/,
    ],
    [
      "miscounts a revision",
      (answer) => {
        for (const event of history(answer)) event["revision"] += 1;
      },
      /event 98\.1\.revision: expected 1, saw 2/,
    ],
    [
      "misplaces an event",
      (answer) => {
        for (const event of history(answer)) event["position"] += 5000;
      },
      /event 98\.1\.position/,
    ],
    [
      "numbers the last event of a page differently",
      (answer) => {
        const last = history(answer).at(-1);
        if (last) last["at"].ordinal += 1;
      },
      /event \d+\.\d+: not seen\n(.*\n)*event \d+\.\d+: not expected/,
    ],
  ])("%s, which a summary does not show", (_what, mistake, says) => {
    const { full, short } = follow(mistake);
    expect(full.join("\n")).toMatch(says);
    expect(short).toBe(false);
  });
});

describe("a reader that is given something else than is held", () => {
  it.each<[string, (seen: Seen) => void, RegExp]>([
    [
      "the deadline the provider stated in place of the real one",
      ({ records }) => {
        for (const { raw, shown } of records)
          if (raw["freshness"].expiresAt) shown["freshness"].expiresAt = raw["freshness"].expiresAt;
      },
      /renewed shown\.freshness\.expiresAt/,
    ],
    [
      "no stated deadline where there was one",
      ({ records }) => {
        for (const { raw } of records) delete raw["freshness"].expiresAt;
      },
      /renewed\.raw\.freshness\.expiresAt: expected .+, saw nothing/,
    ],
    [
      "a receipt of another peer",
      ({ records }) => {
        for (const { shown } of records)
          shown["provenance"].originChain[0].instanceId = "c.example.org";
      },
      /receipt\.0\.instanceId/,
    ],
    [
      "no receipt",
      ({ records }) => {
        for (const { shown } of records) delete shown["provenance"].originChain;
      },
      /receipt: expected .+, saw nothing/,
    ],
    [
      "a receipt from before the record came",
      ({ records }) => {
        for (const { shown } of records)
          shown["provenance"].originChain[0].receivedAt = "2026-10-01T10:00:00.000Z";
      },
      /nothing like it arrived at/,
    ],
    [
      "a body that is not the one stored",
      ({ records }) => {
        for (const { shown } of records) shown["domain"] = "parking";
      },
      /shown\.domain: expected "roads", saw "parking"/,
    ],
    [
      "one record twice",
      ({ records }) => {
        if (records[0]) records.push(records[0]);
      },
      /not expected/,
    ],
    ["an event less", ({ events }) => void events.pop(), /event \d+\.\d+: not seen/],
    ["a history backwards", ({ events }) => void events.reverse(), /not in order/],
    [
      "a gap nobody named",
      ({ gaps }) =>
        void gaps.push({
          reason: "retention",
          after: { version: 0, ordinal: 0 },
          through: { version: 1, ordinal: 1 },
        }),
      /gap retention .+: not expected/,
    ],
  ])("%s", (_what, misread, says) => {
    expect(follow(undefined, misread).full.join("\n")).toMatch(says);
  });
});

it("compares readings as it does situations", () => {
  const { full } = follow((answer, step) => {
    if (/new speed/.test(step)) items(answer)[0]!["record"].result.value = 96;
  });
  expect(full.join("\n")).toMatch(/raw\.result\.value: expected 95, saw 96/);
});
