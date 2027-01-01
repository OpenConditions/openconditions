import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Json, ProtocolError, Subscriber, selectionName } from "./independent-consumer.js";

/**
 * Whether the document and the vectors are enough to build a subscriber: one
 * that was built from nothing else sends the same requests, shows the same
 * records until the same instants and keeps the same events.
 */
const vector = JSON.parse(
  readFileSync(new URL("./vectors/exchange.json", import.meta.url), "utf8"),
) as {
  publisher: string;
  subscriber: string;
  selections: Json[];
  steps: {
    name: string;
    at: string;
    request?: Json;
    answer?: Json;
    pushed?: Json;
    holds: Json[];
    events: [string, string][];
  }[];
};

/** The request the subscriber would make of the kind the step makes. */
function asks(subscriber: Subscriber, request: Json): Json {
  const source = () =>
    [...subscriber.grants.values()].find((g) => g.grant === request["grant"])?.selection["source"];
  switch (request["type"]) {
    case "ProductsRequest":
      return subscriber.products();
    case "GrantsRequest":
      return subscriber.askForGrants();
    case "ChecksRequest":
      return subscriber.check();
    case "CurrentRequest":
      return subscriber.page(source());
    case "EventsRequest":
      return subscriber.askForEvents(source());
    case "ControlsRequest":
      return subscriber.askForErasures(source());
    default:
      throw new Error(`the vectors ask for ${request["type"]}`);
  }
}

/** Follows the conversation up to a step, and returns the subscriber before its answer. */
function follow(upTo: number, check = false): Subscriber {
  let walk = "";
  const { subscriber: self, publisher, selections, steps } = vector;
  const subscriber = new Subscriber(self, publisher, selections, () => walk);
  for (const [i, step] of steps.entries()) {
    walk = step.request?.["walk"] ?? "";
    if (i === upTo) return subscriber;
    if (step.request !== undefined) {
      const asked = asks(subscriber, step.request);
      if (check) expect(asked, step.name).toEqual(step.request);
      subscriber.take(step.request, step.answer as Json, step.at);
    } else if (step.pushed !== undefined) subscriber.pushed(step.pushed, step.at);
    if (!check) continue;
    expect(subscriber.holds(step.at), step.name).toEqual(step.holds);
    expect(subscriber.happenings(), step.name).toEqual(step.events);
  }
  return subscriber;
}

it("follows a source through all that happens to it, by the document alone", () => {
  follow(Number.POSITIVE_INFINITY, true);
});

it("names a selection as its grant will", () => {
  const { selections } = JSON.parse(
    readFileSync(new URL("./vectors/pull.json", import.meta.url), "utf8"),
  ) as { selections: { selection: Json; hash: string }[] };
  expect(selections.map(({ selection }) => selectionName(selection))).toEqual(
    selections.map(({ hash }) => hash),
  );
});

describe("an answer the document has it refuse", () => {
  const nth = (name: RegExp) => vector.steps.findIndex((step) => name.test(step.name));
  const altered = (step: number, change: (answer: Json) => void) => {
    const subscriber = follow(step);
    const { request, answer, at } = vector.steps[step] as (typeof vector.steps)[number];
    const other = structuredClone(answer) as Json;
    change(other);
    asks(subscriber, request as Json);
    const before = subscriber.holds(at);
    const history = structuredClone(subscriber.history);
    const held = structuredClone(subscriber.grants);
    expect(() => subscriber.take(request as Json, other, at)).toThrow(ProtocolError);
    expect(subscriber.holds(at)).toEqual(before);
    expect(subscriber.history).toEqual(history);
    expect(subscriber.grants).toEqual(held);
  };
  const first = nth(/sites and their readings/);
  const changes = nth(/reads what changed, and learns/);

  it.each(["after", "through"] as const)(
    "refuses an end or a renewal outside the %s boundary",
    (edge) => {
      for (const kind of ["ends", "renewals"]) {
        altered(changes, (a) => {
          const interval = a["intervals"][0];
          const at = edge === "after" ? interval.after : interval.through + 1;
          interval[kind] = kind === "ends" ? [at] : [{ expiresAt: null, at: [at] }];
        });
      }
    },
  );

  it.each([
    [
      "for another instance",
      first,
      (a: Json) => {
        a["audience"] = "c.example.org";
      },
    ],
    [
      "of an earlier history",
      first,
      (a: Json) => {
        a["history"] = { epoch: "x", startedAt: "2020-01-01T00:00:00Z" };
      },
    ],
    [
      "of another walk",
      first,
      (a: Json) => {
        a["walk"] = "x";
      },
    ],
    [
      "that leaves a class out",
      first,
      (a: Json) => {
        a["intervals"].shift();
      },
    ],
    [
      "that leaves a stretch out",
      first,
      (a: Json) => {
        a["intervals"][0].after = 1;
      },
    ],
    [
      "that ends early",
      first,
      (a: Json) => {
        a["intervals"].pop();
      },
    ],
    [
      "with changes since nothing",
      first,
      (a: Json) => {
        a["intervals"][0].mode = "changes";
      },
    ],
    [
      "with a record of another source",
      first,
      (a: Json) => {
        a["intervals"][0].items[0].record.id = "oc:feature:nl-other:s1";
      },
    ],
    [
      "ending a record it states",
      changes,
      (a: Json) => {
        const interval = a["intervals"][0];
        interval.ends = [interval.items[0].at];
      },
    ],
    [
      "with a named body newer than its page",
      nth(/asks for them by position/),
      (a: Json) => {
        a["bodies"][0].version = a["version"] + 1;
      },
    ],
    [
      "missing a grant",
      nth(/learns from a check/),
      (a: Json) => {
        a["history"] = { epoch: "next", startedAt: "2030-01-01T00:00:00Z" };
        a["results"].pop();
      },
    ],
    [
      "answering another grant",
      nth(/learns from a check/),
      (a: Json) => {
        a["results"][1].grant = "0b7d9a52-5a1e-4a3c-9a55-2f1d7c1f6b11";
      },
    ],
    [
      "silent on what was asked for",
      nth(/asks for them by position/),
      (a: Json) => {
        a["bodies"] = [];
        a["gone"] = [];
      },
    ],
    [
      "with events out of order",
      nth(/changes as events/),
      (a: Json) => {
        a["events"].reverse();
      },
    ],
  ] as const)("is one %s", (_what, step, change) => altered(step, change));
});
