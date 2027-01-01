import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Json, ProtocolError, Subscriber, selectionName } from "./independent-consumer.js";
import convergence from "./vectors/convergence.json" with { type: "json" };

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
function follow(upTo: number, check = false, nextWalk?: () => string | undefined): Subscriber {
  let walk = "";
  const { subscriber: self, publisher, selections, steps } = vector;
  const subscriber = new Subscriber(self, publisher, selections, () => nextWalk?.() ?? walk);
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

it("keeps the publisher's gaps and the newer push through erasure, refusal and repair", () => {
  const start = vector.steps.findIndex((s) => s.name === convergence.after);
  expect(start).toBeGreaterThan(0);
  let walk: string | undefined;
  const subscriber = follow(start + 1, false, () => walk);
  const grant = subscriber.grants.get(selectionName(vector.selections[0]!))!;
  for (const step of convergence.steps) {
    if (step.request) {
      walk = step.request.walk;
      expect(asks(subscriber, step.request), step.name).toEqual(step.request);
      if (step.beforeAnswer) subscriber.pushed(step.beforeAnswer, step.at);
      subscriber.take(step.request, step.answer, step.at);
    } else {
      subscriber.pushed(step.pushed, step.at);
      subscriber.pushed(step.pushed, step.at);
      expect(subscriber.askForErasures("nl-ndw-events")["after"]).toBeUndefined();
    }
    expect(
      subscriber
        .holds(step.at)
        .map((r) => r.says)
        .sort(),
      step.name,
    ).toEqual(step.headlines);
    expect(grant.baseVersion, step.name).toBe(step.baseVersion);
    expect(subscriber.happenings(), step.name).toHaveLength(step.events);
    expect(subscriber.happenings(step.at), step.name).toHaveLength(
      step.baseVersion === null ? 0 : step.events,
    );
    if (step.pushed)
      expect(subscriber.happenings().some(([, id]) => id.endsWith(":erased"))).toBe(false);
    expect(grant.gaps, step.name).toHaveLength(step.gaps);
    if (step.gaps) {
      expect(grant.gaps).toEqual(convergence.steps[1]!.answer!.gaps);
      expect(subscriber.askForEvents("nl-ndw-events")["after"]).toEqual({
        version: 99,
        ordinal: 2147483647,
      });
    }
  }
});

it("discards a walk even when only the last page withheld a record", () => {
  const index = vector.steps.findIndex((s) => /last page, and shows/.test(s.name));
  const subscriber = follow(index);
  const { request, answer, at } = vector.steps[index]!;
  const last = structuredClone(answer!);
  const interval = last["intervals"][0];
  last["withheld"] = [{ class: interval.class, at: interval.items.pop().at }];
  asks(subscriber, request!);
  subscriber.take(request!, last, at);
  expect(subscriber.holds(at)).toEqual([]);
  const restart = subscriber.page(last["source"]);
  expect(restart["page"]).toBe(1);
  expect(restart["base"]).toBeUndefined();
  expect(restart["next"]).toBeUndefined();
});

it("keeps the readings and sites when a situations-only subscription resets", () => {
  const index = vector.steps.findIndex((s) => /reads what changed, and learns/.test(s.name));
  const subscriber = follow(index);
  const { at } = vector.steps[index]!;
  const before = subscriber.holds(at).filter((r) => r.source === "nl-ndw-flow");
  expect(before).toHaveLength(3);
  subscriber.pushed(
    { orderedItems: [], gap: { reason: "restricted", reset: true, classes: ["situation"] } },
    at,
  );
  expect(subscriber.holds(at)).toEqual(before);
  expect(subscriber.happenings(at)).toEqual([]);
  expect(subscriber.happenings()).toHaveLength(7);
});

it("hides only the pending source, cancels its walk and ignores the late answer", () => {
  const index = vector.steps.findIndex((s) => /reads what changed, and learns/.test(s.name));
  const subscriber = follow(index);
  const { request, answer, at } = vector.steps[index]!;
  const source = answer!["source"];
  asks(subscriber, request!);
  const pending = structuredClone(vector.steps[index - 1]!.answer!);
  pending["results"][0] = {
    grant: request!["grant"],
    status: "pending",
    reason: "rebuilding",
    controls: false,
    events: false,
  };
  subscriber.take(subscriber.check(), pending, at);
  subscriber.take(request!, answer!, at);
  expect(subscriber.holds(at).map((r) => r.source)).toEqual([
    "nl-ndw-flow",
    "nl-ndw-flow",
    "nl-ndw-flow",
  ]);
  expect(subscriber.happenings(at)).toEqual([]);
  expect(subscriber.happenings()).toHaveLength(7);
  expect(subscriber.page(source)).toMatchObject({ page: 1 });
  expect(subscriber.page(source)["base"]).toBeUndefined();
});

it.each(["item", "end", "unstated", "renewal"])(
  "does not let an older changes page affect a newer pushed body (%s)",
  (kind) => {
    const index = vector.steps.findIndex((s) => /reads what changed, and learns/.test(s.name));
    const subscriber = follow(index);
    const { request, answer, at } = vector.steps[index]!;
    const page = structuredClone(answer!);
    const interval = page["intervals"][0];
    const item = interval.items.shift();
    if (kind === "item") interval.items.unshift(item);
    if (kind === "end") interval.ends.push(item.at);
    if (kind === "renewal") interval.renewals.push({ expiresAt: at, at: [item.at] });
    asks(subscriber, request!);
    subscriber.pushed(
      {
        orderedItems: [
          {
            operation: "update",
            sourceId: page["source"],
            sourceEpoch: page["epoch"],
            recordClass: interval.class,
            position: item.at,
            version: page["version"] + 1,
            recordId: item.record.id,
            record: { ...item.record, headline: [{ lang: "en", text: "newer" }] },
          },
        ],
      },
      at,
    );
    const latest = () => subscriber.holds(at).find((row) => row.id === item.record.id)?.says;
    expect(latest()).toBe("newer");
    subscriber.take(request!, page, at);
    expect(latest()).toBe("newer");
  },
);

it("does not revive an erased position whose first body arrives after the push", () => {
  const index = vector.steps.findIndex((s) => /takes a pushed record early/.test(s.name));
  const subscriber = follow(index);
  const { pushed, at } = vector.steps[index]!;
  const incoming = pushed!["orderedItems"][1];
  const erase = {
    operation: "erase",
    version: incoming.version + 1,
    recordClass: incoming.recordClass,
    sourceId: incoming.sourceId,
    sourceEpoch: incoming.sourceEpoch,
    position: incoming.position,
  };
  subscriber.pushed({ orderedItems: [erase] }, at);
  subscriber.pushed(pushed!, at);
  expect(subscriber.holds(at).some((r) => r.id === incoming.recordId)).toBe(false);
  expect(subscriber.page(incoming.sourceId)["base"]).toBeUndefined();
});

it("retains a shorter limit from a check that crossed a walk", () => {
  const end = vector.steps.findIndex((step) => /last page, and shows/.test(step.name));
  const subscriber = follow(end);
  const { request, answer, at } = vector.steps[end]!;
  const changed = structuredClone(vector.steps.find((s) => /both changed/.test(s.name))!.answer!);
  for (const result of changed["results"]) result.evidence.recordsUntil = at;
  subscriber.take(subscriber.check(), changed, at);
  subscriber.take(request!, answer!, at);
  expect(subscriber.holds(at)).toEqual([]);
});

it("takes an equal-version body under its grant after an exit, then resets on a gap", () => {
  const index = vector.steps.findIndex((s) => /reads what changed, and learns/.test(s.name));
  const subscriber = follow(index);
  const { request, answer, at } = vector.steps[index]!;
  const page = answer!;
  const interval = page["intervals"][0];
  const item = interval.items[0];
  const has = () => subscriber.holds(at).some((r) => r.id === item.record.id);
  expect(has()).toBe(true);
  subscriber.pushed(
    {
      orderedItems: [
        {
          operation: "exit",
          sourceId: page["source"],
          sourceEpoch: page["epoch"],
          position: item.at,
          version: item.version,
          recordClass: interval.class,
          recordId: item.record.id,
        },
      ],
    },
    at,
  );
  expect(has()).toBe(false);
  expect(
    subscriber.check()["checks"].find((c: Json) => c["grant"] === page["grant"]).base,
  ).toBeUndefined();
  asks(subscriber, request!);
  subscriber.take(request!, page, at);
  expect(has()).toBe(true);
  const events = subscriber.happenings();
  subscriber.pushed({ orderedItems: [], gap: { reason: "unproven", reset: true } }, at);
  expect(subscriber.holds(at)).toEqual([]);
  expect(subscriber.happenings()).toEqual(events);
});

it("does not ask for a named absence again after a renewal at the same version", () => {
  const index = vector.steps.findIndex((s) => /asks for them by position/.test(s.name));
  const subscriber = follow(index);
  const { request, answer, at } = vector.steps[index]!;
  const page = structuredClone(answer!);
  const interval = page["intervals"][0];
  const gone = page["gone"][0].at;
  interval.ends = interval.ends.filter((at: number) => at !== gone);
  interval.renewals[0].at.push(gone);
  asks(subscriber, request!);
  subscriber.take(request!, page, at);
  expect(subscriber.page(page["source"])["bodies"]).toBeUndefined();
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
  const checks = vector.steps.findIndex((step) => step.request?.["type"] === "ChecksRequest");
  const renewal = vector.steps.findIndex((step) => step.request?.["type"] === "GrantsRequest");

  it("missing result in a check", () => altered(checks, (a) => a["results"].pop()));
  it("contradictory results for one grant", () =>
    altered(checks, (a) => {
      a["results"][1] = { ...a["results"][0], status: "ended", reason: "withdrawn" };
    }));
  it("unanswered renewal", () => altered(renewal, (a) => a["results"].pop()));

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
