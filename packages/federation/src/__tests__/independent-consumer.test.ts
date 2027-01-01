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
      subscriber.take(asked, step.answer as Json, step.at);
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
      const asked = asks(subscriber, step.request);
      expect(asked, step.name).toEqual(step.request);
      if (step.beforeAnswer) subscriber.pushed(step.beforeAnswer, step.at);
      subscriber.take(asked, step.answer, step.at);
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

describe("controls and retained history", () => {
  const first = vector.steps.findIndex((s) => s.name === convergence.after);
  const { at, answer: events } = vector.steps[first]!;
  const source = events!["source"];
  const grants = vector.steps.find((s) => s.answer?.["type"] === "GrantsAnswer")!.answer!;
  const check = vector.steps.find((s) => /told of an erasure/.test(s.name))!.answer!;
  const controls = vector.steps.find((s) => s.answer?.["type"] === "ControlsPage")!.answer!;
  const later = convergence.steps[1]!.answer!;
  const history = () => {
    const subscriber = follow(first + 1);
    subscriber.take(subscriber.askForEvents(source), later, at);
    return subscriber;
  };
  const blocked = (subscriber: Subscriber) => {
    expect(subscriber.happenings(at)).toEqual([]);
    expect(subscriber.gaps(at)).toEqual([]);
    expect(() => subscriber.page(source)).toThrow(/controls/);
    expect(() => subscriber.askForEvents(source)).toThrow(/controls/);
  };

  it("waits for the last erasure even after a timeout and a quiet check", () => {
    const subscriber = history();
    const before = subscriber.holds(at);
    const current = subscriber.page(source);
    const stale = subscriber.askForEvents(source);
    subscriber.take(subscriber.check(), check, at);
    expect(subscriber.holds(at)).toEqual(before);
    blocked(subscriber);
    const lost = subscriber.askForErasures(source);
    expect(subscriber.askForErasures(source)).toEqual(lost);
    const [erase] = controls["controls"];
    subscriber.take(
      subscriber.askForErasures(source),
      {
        ...controls,
        through: erase.at,
        more: true,
      },
      at,
    );
    expect(subscriber.happenings()).toHaveLength(6);
    expect(subscriber.askForErasures(source)["after"]).toEqual(erase.at);
    const quiet = structuredClone(check);
    quiet["results"][0].controls = false;
    subscriber.take(subscriber.check(), quiet, at);
    blocked(subscriber);
    const final = {
      ...controls,
      controls: [
        { ...erase, at: { version: 103, ordinal: 2 }, position: events!["events"][1].position },
      ],
    };
    subscriber.take(subscriber.askForErasures(source), final, at);
    expect(subscriber.happenings(at)).toHaveLength(5);
    expect(subscriber.gaps(at)).toEqual(later.gaps);
    expect(subscriber.askForErasures(source)["after"]).toEqual(controls["through"]);
    subscriber.take(
      stale,
      { ...later, after: later.through, through: controls["through"], gaps: [] },
      at,
    );
    expect(subscriber.askForEvents(source)["after"]).toEqual(later.through);
    const page = vector.steps.find((s) => /reads what changed, and learns/.test(s.name))!.answer!;
    subscriber.take(current, { ...page, walk: current["walk"] }, at);
    expect(subscriber.page(source)).toEqual(current);
    expect(subscriber.holds(at).some((r) => r.says === "changes, and did")).toBe(false);
  });

  it("keeps an advertised backlog across a same-epoch change of rights", () => {
    const subscriber = history();
    const inFlight = subscriber.check();
    const next = structuredClone(grants);
    const terms = next["results"][0].granted;
    terms.generation++;
    terms.rights.digest = "b".repeat(32);
    subscriber.take(subscriber.askForGrants(), next, at);
    subscriber.take(inFlight, check, at);
    blocked(subscriber);
    subscriber.take(subscriber.askForGrants(), next, at);
    blocked(subscriber);
    const request = subscriber.askForErasures(source);
    expect(() =>
      subscriber.take(
        request,
        { ...controls, controls: [...controls["controls"], ...controls["controls"]] },
        at,
      ),
    ).toThrow(/disorder/);
    expect(subscriber.askForErasures(source)).toEqual(request);
    blocked(subscriber);
    subscriber.take(request, controls, at);
    expect(subscriber.askForEvents(source)["after"]).toBeUndefined();
  });

  it("retains history on release but checks it before reuse and replays after rights change", () => {
    const subscriber = history();
    const grant = subscriber.grants.get(selectionName(vector.selections[0]!))!;
    subscriber.take(subscriber.askForErasures(source), controls, at);
    const kept = subscriber.happenings(at);
    expect(kept).toHaveLength(6);
    subscriber.take(subscriber.askForGrants([]), { ...grants, results: [] }, at);
    const next = structuredClone(grants);
    const terms = next["results"][0].granted;
    terms.generation++;
    subscriber.take(subscriber.askForGrants(), next, at);
    expect(subscriber.happenings()).toEqual(kept);
    expect(grant.gaps).toEqual(later.gaps);
    blocked(subscriber);
    const quiet = structuredClone(check);
    quiet["results"][0].controls = false;
    subscriber.take(subscriber.check(), quiet, at);
    expect(subscriber.askForEvents(source)["after"]).toEqual(later.through);
    expect(subscriber.page(source)["base"]).toBeUndefined();
    terms.generation++;
    terms.rights.digest = "a".repeat(32);
    subscriber.take(subscriber.askForGrants(), next, at);
    expect(subscriber.happenings()).toEqual([]);
    expect(grant.gaps).toEqual([]);
    expect(subscriber.askForEvents(source)["after"]).toBeUndefined();
    expect(subscriber.askForErasures(source)["after"]).toEqual(controls["through"]);
  });
});

describe("overlapping readings", () => {
  const { at, answer: initial } = vector.steps.find((s) =>
    /sites and their readings/.test(s.name),
  )!;
  const grants = vector.steps.find((s) => s.answer?.["type"] === "GrantsAnswer")!.answer!;
  const flow = vector.selections[1]!;
  const broad = { ...flow, coverage: { observation: "current" } };
  const narrow = { ...broad, area: [4.7, 52.2, 5.1, 52.5] };
  const alerts = { ...broad, uses: ["alerts"] };
  const selections = [broad, narrow, alerts];
  const short = "2026-10-01T10:03:00.000Z";
  const validUntil = "2026-10-01T10:05:00.000Z";
  const long = "2026-10-01T10:09:00.000Z";
  function start() {
    const subscriber = new Subscriber(vector.subscriber, vector.publisher, selections, () =>
      crypto.randomUUID(),
    );
    const results = selections.map((selection, i) => ({
      granted: {
        ...grants["results"][1].granted,
        grant: crypto.randomUUID(),
        selection: selectionName(selection),
        uses: i === 2 ? ["alerts"] : ["display"],
      },
    }));
    subscriber.take(subscriber.askForGrants(), { ...grants, results }, at);
    const send = (selection: Json, interval: Json, version = 98) => {
      const request = subscriber.page(selection);
      subscriber.take(
        request,
        {
          ...initial,
          grant: request["grant"],
          walk: request["walk"],
          baseVersion: request["base"] ? version - 1 : null,
          startVersion: version,
          version,
          intervals: [interval],
        },
        at,
      );
    };
    const whole = structuredClone(initial!["intervals"][1]);
    const reading = whole.items[0].record;
    reading.freshness.expiresAt = short;
    reading.validUntil = validUntil;
    return { subscriber, send, whole };
  }

  it.each([long, null])("caps a renewal to %s at the reading's own validity", (expiresAt) => {
    const { subscriber, send, whole } = start();
    send(broad, whole);
    const until = (use = "display") => subscriber.holds(at, use).map((r) => r.until);
    expect(until()).toEqual([short]);
    const renew = (selection: Json, expiry: string | null) =>
      send(
        selection,
        {
          ...whole,
          mode: "changes",
          items: [],
          renewals: [{ expiresAt: expiry, at: [whole.items[0].at] }],
        },
        99,
      );
    renew(broad, expiresAt);
    expect(until()).toEqual([validUntil]);
    send(narrow, whole);
    expect(until()).toEqual([validUntil]);
    send(alerts, whole);
    expect(until("alerts")).toEqual([short]);
    expect(subscriber.holds(validUntil)).toEqual([]);
  });

  it("uses the longest eligible proof once and never borrows a different use's body", () => {
    const { subscriber, send, whole } = start();
    send(narrow, whole);
    send(broad, whole);
    expect(subscriber.holds(at).map((r) => r.until)).toEqual([short]);
    send(alerts, whole);
    const next = vector.steps.find((s) => /reads the new speed/.test(s.name))!.answer!;
    send(alerts, next["intervals"][1], 99);
    expect(subscriber.holds(at)).toEqual([]);
    expect(subscriber.holds(at, "alerts").map((r) => r.says)).toEqual([95]);
  });
});

it("shows the rest when the last page withheld a record, and forgets what it held of that", () => {
  const index = vector.steps.findIndex((s) => /last page, and shows/.test(s.name));
  const subscriber = follow(index);
  const { request, answer, at } = vector.steps[index]!;
  const last = structuredClone(answer!);
  const interval = last["intervals"][0];
  const left = interval.items.pop();
  last["withheld"] = [{ class: interval.class, at: left.at }];
  const complete = follow(index + 1).holds(at);
  subscriber.take(asks(subscriber, request!), last, at);
  expect(subscriber.holds(at)).toEqual(complete.filter((r) => r.id !== left.record.id));
  expect(subscriber.holds(at).length).toBeLessThan(complete.length);
  const asked = subscriber.check()["checks"] as Json[];
  expect(asked.find((c) => c["grant"] === last["grant"])!["base"]).toBe(last["done"].base);
});

function reset(subscriber: Subscriber, highWaterMark = "9007199254740992.9") {
  return {
    epoch: subscriber.history!.epoch,
    highWaterMark,
    orderedItems: [],
    gap: { reason: "restricted", reset: true, scope: "a".repeat(64), classes: ["situation"] },
  };
}

it("waits for the overlap after an exit overtakes a replacement page", () => {
  const index = vector.steps.findIndex((s) => /first page of the situations/.test(s.name));
  const subscriber = follow(index);
  const { at, answer: first } = vector.steps[index]!;
  const source = first!["source"];
  subscriber.beginHandover(source);
  const request = subscriber.page(source);
  const item = first!["intervals"][0].items[0];
  const exit = {
    operation: "exit",
    sourceId: source,
    sourceEpoch: first!["epoch"],
    position: item.at,
    version: 99,
    recordClass: "situation",
    recordId: item.record.id,
  };
  subscriber.pushed({ orderedItems: [exit] }, at);
  subscriber.take(request, first!, at);
  const last = vector.steps[index + 1]!.answer!;
  subscriber.take(subscriber.page(source), last, at);
  expect(subscriber.holds(at)).toEqual([]);
  expect(subscriber.check()["checks"][0].base).toBeUndefined();
  const overlap = subscriber.page(source);
  expect(overlap["base"]).toBe(last["done"].base);
  const update = convergence.steps[0]!.beforeAnswer!.orderedItems[0]!;
  subscriber.take(
    overlap,
    {
      ...last,
      walk: overlap["walk"],
      page: 1,
      startVersion: 99,
      version: 99,
      baseVersion: 98,
      intervals: [
        {
          class: "situation",
          after: 0,
          through: 1006,
          mode: "changes",
          items: [{ at: item.at, version: 99, record: update.record }],
        },
      ],
    },
    at,
  );
  expect(subscriber.holds(at)).toHaveLength(5);
  expect(subscriber.holds(at).find((r) => r.id === item.record.id)?.says).toBe("changes, and did");
});

function resetAndRepair() {
  const index = vector.steps.findIndex((s) => /first page of the situations/.test(s.name));
  const subscriber = follow(index + 2);
  const { at } = vector.steps[index]!;
  const page = reset(subscriber);
  subscriber.pushed(page, at);
  expect(subscriber.holds(at)).toEqual([]);
  for (const step of vector.steps.slice(index, index + 2)) {
    const current = subscriber.page(step.answer!["source"]);
    subscriber.take(current, { ...step.answer, walk: current["walk"] }, at);
  }
  expect(subscriber.holds(at)).toHaveLength(5);
  return { subscriber, page, at };
}

it("applies a reset once per verified history and channel but always processes erasures", () => {
  const { subscriber, page, at } = resetAndRepair();
  subscriber.pushed(page, at);
  subscriber.pushed(reset(subscriber, "9007199254740991.99"), at);
  subscriber.pushed(
    { ...page, epoch: crypto.randomUUID(), highWaterMark: "9007199254740993.0" },
    at,
  );
  expect(subscriber.holds(at)).toHaveLength(5);
  const erase = convergence.steps[2]!.pushed!.orderedItems;
  subscriber.pushed({ ...page, orderedItems: erase }, at);
  expect(subscriber.holds(at)).toHaveLength(4);
  expect(subscriber.holds(at).some((r) => r.id.endsWith(":erased"))).toBe(false);
  subscriber.pushed(reset(subscriber, "9007199254740992.10"), at);
  expect(subscriber.holds(at)).toEqual([]);
});

it.each([
  ["priority", { priorityRestricted: true }],
  ["scope", { scope: "b".repeat(64) }],
  ["classes", { classes: ["situation", "feature"] }],
  ["next transaction", { highWaterMark: "9007199254740993.0" }],
] as const)("keeps reset cursors distinct by %s", (_channel, change) => {
  const { subscriber, page, at } = resetAndRepair();
  const next =
    "scope" in change || "classes" in change
      ? { ...page, gap: { ...page.gap, ...change } }
      : { ...page, ...change };
  subscriber.pushed(next, at);
  expect(subscriber.holds(at)).toEqual([]);
});

it("rejects an incomplete reset before applying even a valid entry", () => {
  const { subscriber, page, at } = resetAndRepair();
  const erase = convergence.steps[2]!.pushed!.orderedItems;
  const before = subscriber.holds(at);
  for (const invalid of [
    { gap: { reset: true, reason: "restricted" } },
    { highWaterMark: "09.1" },
    { epoch: "unknown" },
  ]) {
    expect(() => subscriber.pushed({ ...page, orderedItems: erase, ...invalid }, at)).toThrow(
      ProtocolError,
    );
    expect(subscriber.holds(at)).toEqual(before);
  }
});

it("keeps the readings and sites when a situations-only subscription resets", () => {
  const index = vector.steps.findIndex((s) => /reads what changed, and learns/.test(s.name));
  const subscriber = follow(index);
  const { at } = vector.steps[index]!;
  const before = subscriber.holds(at).filter((r) => r.source === "nl-ndw-flow");
  expect(before).toHaveLength(3);
  subscriber.pushed(reset(subscriber), at);
  expect(subscriber.holds(at)).toEqual(before);
  expect(subscriber.happenings(at)).toEqual([]);
  expect(subscriber.happenings()).toHaveLength(7);
});

it("hides only the pending source, cancels its walk and ignores the late answer", () => {
  const index = vector.steps.findIndex((s) => /reads what changed, and learns/.test(s.name));
  const subscriber = follow(index);
  const { request, answer, at } = vector.steps[index]!;
  const source = answer!["source"];
  const asked = asks(subscriber, request!);
  const pending = structuredClone(vector.steps[index - 1]!.answer!);
  pending["results"][0] = {
    grant: request!["grant"],
    status: "pending",
    reason: "rebuilding",
    controls: false,
    events: false,
  };
  subscriber.take(subscriber.check(), pending, at);
  subscriber.take(asked, answer!, at);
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
    const asked = asks(subscriber, request!);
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
    subscriber.take(asked, page, at);
    expect(latest()).toBe("newer");
  },
);

it("does not revive an erased position whose first body arrives after the push", () => {
  const index = vector.steps.findIndex((s) => /takes a pushed record early/.test(s.name));
  const subscriber = follow(index);
  const { pushed, at } = vector.steps[index]!;
  const incoming = pushed!["orderedItems"][1];
  const { base } = subscriber.page(incoming.sourceId);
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
  // Hidden until the changes since the last finished walk are read, and no more than those.
  expect(subscriber.holds(at).filter((r) => r.source === incoming.sourceId)).toEqual([]);
  expect(subscriber.page(incoming.sourceId)["base"]).toBe(base);
});

it("retains a shorter limit from a check that crossed a walk", () => {
  const end = vector.steps.findIndex((step) => /last page, and shows/.test(step.name));
  const subscriber = follow(end);
  const { request, answer, at } = vector.steps[end]!;
  const asked = asks(subscriber, request!);
  const changed = structuredClone(vector.steps.find((s) => /both changed/.test(s.name))!.answer!);
  for (const result of changed["results"]) result.evidence.recordsUntil = at;
  subscriber.take(subscriber.check(), changed, at);
  subscriber.take(asked, answer!, at);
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
  const asked = asks(subscriber, request!);
  subscriber.take(asked, page, at);
  expect(has()).toBe(true);
  const events = subscriber.happenings();
  subscriber.pushed(
    {
      ...reset(subscriber),
      gap: { reason: "unproven", reset: true, scope: "b".repeat(64) },
    },
    at,
  );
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
  const asked = asks(subscriber, request!);
  subscriber.take(asked, page, at);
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
    const asked = asks(subscriber, request as Json);
    const before = subscriber.holds(at);
    const history = structuredClone(subscriber.history);
    const held = structuredClone(subscriber.grants);
    expect(() => subscriber.take(asked, other, at)).toThrow(ProtocolError);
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
      "granting unrequested uses",
      renewal,
      (a: Json) => {
        a["results"][0].granted.uses = ["alerts"];
      },
    ],
    [
      "granting a withdrawn generation",
      renewal,
      (a: Json) => {
        a["results"][0].granted.withdrawnThrough = 1;
      },
    ],
    [
      "reusing a grant ID",
      renewal,
      (a: Json) => {
        a["results"][1].granted.grant = a["results"][0].granted.grant;
      },
    ],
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
