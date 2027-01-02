import { drainSkipped } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { GEONET_ACQUISITION, GEONET_MAX_EVENTS } from "../geonet/operations.js";
import {
  GeonetService,
  type Polled,
  pollGeonet,
  type Quake,
  quakesBefore,
} from "./helpers/geonet-service.js";

const START = Date.parse("2026-11-10T12:00:00.000Z");
/** `minutes` after the first poll. */
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
/** The same as GeoNet writes its clocks. */
const clock = (minutes: number) => at(minutes).replace("Z", "000Z");
/** Of an event whose change the catalogue does not name when asked for what was updated. */
const UNNAMED = { touched: clock(-60) };

const serviceOf = (count: number) => new GeonetService(quakesBefore(at(0), count));

interface Settled {
  last: Polled;
  polls: readonly Polled[];
  /** When the last poll was. */
  minutes: number;
}
const known = new Map<number, Settled>();
/** Polls of `count` events every ten minutes until every one was read and a poll asks for none. */
function settle(count: number): Settled {
  const service = serviceOf(count);
  const polls = [pollGeonet(service, at(0))];
  for (let n = 1; n < 10; n++) {
    const last = pollGeonet(service, at(n * 10), polls.at(-1));
    if (last.items.length === 0) return { last, polls, minutes: n * 10 };
    polls.push(last);
  }
  throw new Error("it never comes to rest");
}
/** The same once for all tests, with a service of each one's own. */
function settled(count: number): Settled & { service: GeonetService } {
  const done = known.get(count) ?? settle(count);
  known.set(count, done);
  return { ...done, service: serviceOf(count) };
}
const idOf = (n: number) => `2026p${100_000 + n}`;
const situation = ({ out }: Polled, id: string) =>
  out.situations.find((d) => String(d["id"]).endsWith(id));
const stateOf = ({
  out,
}: Polled): { events: Record<string, Record<string, unknown>>; floor?: number } =>
  JSON.parse(Buffer.from(out.state!.data).toString("utf8"));

describe("what GeoNet is asked for", () => {
  it("reads 170 events over several polls, each done within half its time at a second a request", () => {
    const { polls, last } = settled(170);
    expect(polls.map(({ items }) => items.length)).toEqual([48, 48, 48, 26]);
    for (const poll of polls) {
      expect(poll.requests).toBeLessThanOrEqual(GEONET_ACQUISITION.timeoutSec / 2);
      // A part is no whole: nothing ends for not having been read.
      expect(poll.out).toMatchObject({ situationsComplete: false, ended: [] });
      expect([...poll.inForce.keys()]).toEqual(expect.arrayContaining(poll.items));
    }
    expect(new Set(polls.flatMap(({ items }) => items)).size).toBe(170);
    expect(polls.map(({ inForce }) => inForce.size)).toEqual([48, 96, 144, 170]);
    expect(last.inForce.size).toBe(170);
  });

  it("asks a quiet GeoNet for its lists alone, and states every record again as it is", () => {
    const { last, polls, minutes } = settled(170);
    expect(last.asked).toEqual({ recent: 1, window: 2 });
    expect(last.out.situations).toHaveLength(170);
    for (const draft of last.out.situations)
      expect(draft).toMatchObject({ freshness: { fetchedAt: at(minutes) } });
    expect(last.inForce).toEqual(polls.at(-1)!.inForce);
    expect(stateOf(last)).toEqual(stateOf(polls.at(-1)!));
  });

  it("starts with the newest and strongest, a day counting as much as one magnitude", () => {
    const service = serviceOf(170);
    service.set(idOf(0), { magnitude: 5.8 });
    const { items } = pollGeonet(service, at(0));
    expect(items).toContain(idOf(0));
    expect(items).not.toContain(idOf(1));
    expect(items).toContain(idOf(169));
  });
});

describe("a change at GeoNet", () => {
  /** A poll after every event was read, once `change` has come about. */
  const changed = (change: (service: GeonetService, now: string) => void, count = 20) => {
    const { service, last, minutes } = settled(count);
    change(service, clock(minutes + 5));
    return { service, poll: pollGeonet(service, at(minutes + 10), last), minutes: minutes + 10 };
  };

  it("has only its own event asked for, also where the recent list no longer reaches it", () => {
    const { poll } = changed(
      (service, now) => service.set(idOf(3), { magnitude: 3.3, clock: now, ...UNNAMED }),
      120,
    );
    expect(poll.items).toEqual([idOf(3)]);
    expect(poll.requests).toBe(6);
    expect(situation(poll, idOf(3))).toMatchObject({ details: { magnitude: { value: 3.3 } } });
    expect(poll.out.situations).toHaveLength(120);
  });

  it("smaller than the list is rounded to is seen where the catalogue names it as updated", () => {
    const { poll } = changed((service, now) => {
      const { magnitude } = service.quakes.get(idOf(3))!;
      service.set(idOf(3), { magnitude: magnitude + 0.01, clock: now });
    });
    expect(poll.items).toEqual([idOf(3)]);
  });

  it("is seen in the recent list, though the catalogue's list still has the event as it was", () => {
    const { poll } = changed((service, now) => {
      const { clock: before, magnitude } = service.quakes.get(idOf(11))!;
      const listedAs = { clock: before, magnitude };
      service.set(idOf(11), { magnitude: 3.1, clock: now, listedAs, ...UNNAMED });
    });
    expect(poll.items).toEqual([idOf(11)]);
    expect(situation(poll, idOf(11))).toMatchObject({ details: { magnitude: { value: 3.1 } } });
  });

  it("brings a new earthquake, before it is classified as well, and its class once it has one", () => {
    const fresh = (now: string): Partial<Quake> => ({ time: now, clock: now, magnitude: 4.1 });
    const { service, poll, minutes } = changed((s, now) => s.set("2026p900001", fresh(now)));
    expect(poll.items).toEqual(["2026p900001"]);
    expect(situation(poll, "2026p900001")).toBeDefined();
    expect(situation(poll, "2026p900001")).not.toHaveProperty("details.magnitude");
    const same = pollGeonet(service, at(minutes + 10), poll);
    expect(same.items).toEqual([]);
    expect(same.inForce.has("2026p900001")).toBe(true);
    service.set("2026p900001", { magnitude: 4.3, clock: clock(minutes + 15), ...UNNAMED });
    const revised = pollGeonet(service, at(minutes + 20), same);
    expect(revised.items).toEqual(["2026p900001"]);
    service.set("2026p900001", { type: "earthquake", clock: clock(minutes + 25) });
    const classified = pollGeonet(service, at(minutes + 30), revised);
    expect(situation(classified, "2026p900001")).toMatchObject({
      details: { magnitude: { value: 4.3 } },
    });
  });

  it("ends an event that is deleted or no earthquake, and asks for it no more", () => {
    const { service, poll, minutes } = changed((s, now) => {
      s.set(idOf(5), { quality: "deleted", listed: false, clock: now });
      s.set(idOf(6), { type: "quarry blast", clock: now });
    });
    expect([...poll.out.ended!].sort()).toEqual([idOf(5), idOf(6)]);
    expect(poll.inForce.size).toBe(18);
    const next = pollGeonet(service, at(minutes + 10), poll);
    expect(next.items).toEqual([]);
    expect(next.out.ended).toEqual([]);
    expect(next.out.situations).toHaveLength(18);
    service.set(idOf(5), { quality: "best", listed: true, clock: clock(minutes + 15) });
    const back = pollGeonet(service, at(minutes + 20), next);
    expect(situation(back, idOf(5))).toBeDefined();
  });

  it("is not waited for behind events nobody has read yet", () => {
    const service = serviceOf(170);
    service.set(idOf(0), { magnitude: 5.8 });
    const first = pollGeonet(service, at(0));
    service.set(idOf(0), { magnitude: 0.5, clock: clock(5) });
    const second = pollGeonet(service, at(10), first);
    expect(second.items).toHaveLength(48);
    expect(situation(second, idOf(0))).toMatchObject({ details: { magnitude: { value: 0.5 } } });
  });

  it("asks last, and once, for what the catalogue has as something else", () => {
    const { service, poll, minutes } = changed((s, now) => {
      for (let n = 0; n < 60; n++)
        s.set(idOf(500 + n), { time: now, clock: now, magnitude: 1, type: "earthquake" });
      const far = { time: now, clock: now, magnitude: 6.3, type: "outside of network interest" };
      s.set("2026p900002", far);
    });
    expect(poll.items).toHaveLength(48);
    expect(poll.items).not.toContain("2026p900002");
    const next = pollGeonet(service, at(minutes + 10), poll);
    expect(next.items.at(-1)).toBe("2026p900002");
    expect(next.inForce.has("2026p900002")).toBe(false);
    expect(pollGeonet(service, at(minutes + 20), next).items).toEqual([]);
    service.set("2026p900002", { type: "earthquake", clock: clock(minutes + 25) });
    const last = pollGeonet(service, at(minutes + 30), next);
    expect(last.inForce.has("2026p900002")).toBe(true);
  });
});

describe("more changes than one poll asks for", () => {
  const all = Array.from({ length: 60 }, (_, n) => idOf(n));

  it("are remembered, though GeoNet names them once", () => {
    const { service, last, minutes } = settled(60);
    for (const id of all) service.set(id, { touched: clock(minutes + 5) });
    const first = pollGeonet(service, at(minutes + 10), last);
    expect(first.items).toHaveLength(48);
    expect(first.inForce.size).toBe(60);
    for (const id of all) service.set(id, { touched: clock(0) });
    const second = pollGeonet(service, at(minutes + 20), first);
    expect([...first.items, ...second.items].sort()).toEqual(all);
    expect(pollGeonet(service, at(minutes + 30), second).items).toEqual([]);
  });

  it("end every event the catalogue takes back, once each was asked for", () => {
    const { service, last, minutes } = settled(60);
    for (const id of all) service.set(id, { type: "other event", clock: clock(minutes + 5) });
    const first = pollGeonet(service, at(minutes + 10), last);
    expect(first.out.ended).toHaveLength(48);
    const second = pollGeonet(service, at(minutes + 20), first);
    expect([...first.out.ended!, ...second.out.ended!].sort()).toEqual(all);
    expect(second.inForce.size).toBe(0);
    expect(pollGeonet(service, at(minutes + 30), second).items).toEqual([]);
  });
});

describe("an event the lists do not settle", () => {
  it("is asked for when it goes missing, and then once an hour", () => {
    const { service, last, minutes } = settled(10);
    service.set(idOf(4), { listed: false });
    const asked: number[] = [];
    let poll = last;
    for (let n = 1; n <= 13; n++) {
      poll = pollGeonet(service, at(minutes + n * 10), poll);
      if (poll.items.length > 0) asked.push(n);
      expect(poll.inForce.has(idOf(4))).toBe(true);
    }
    expect(asked).toEqual([1, 7, 13]);
  });

  it("is asked for at once when it goes missing, though the list lagged behind it before", () => {
    const { service, last, minutes } = settled(10);
    service.set(idOf(4), {
      magnitude: 4,
      clock: clock(minutes + 5),
      listedAs: { magnitude: 3.5 },
    });
    const lagging = pollGeonet(service, at(minutes + 10), last);
    expect(stateOf(lagging).events[idOf(4)]).toHaveProperty("again");
    service.set(idOf(4), { quality: "deleted", listed: false, clock: clock(minutes + 15) });
    const next = pollGeonet(service, at(minutes + 20), lagging);
    expect(next.out.ended).toEqual([idOf(4)]);
  });

  it("is asked for once an hour where it is missing and has no detail either", () => {
    const { service, last, minutes } = settled(10);
    service.set(idOf(4), { listed: false, detailed: false });
    const asked: number[] = [];
    let poll = last;
    for (let n = 1; n <= 8; n++) {
      poll = pollGeonet(service, at(minutes + n * 10), poll);
      if (poll.items.length > 0) asked.push(n);
    }
    expect(asked).toEqual([1, 7]);
  });

  it("is settled again with the list that has it back", () => {
    const { service, last, minutes } = settled(10);
    service.set(idOf(4), { listed: false });
    let poll = pollGeonet(service, at(minutes + 10), last);
    service.set(idOf(4), { listed: true });
    for (let n = 2; n <= 9; n++) {
      poll = pollGeonet(service, at(minutes + n * 10), poll);
      expect(poll.items).toEqual(n === 2 ? [idOf(4)] : []);
    }
  });

  it("is ended by its own answers, and looked at again while the list has it as something else", () => {
    const { service, last, minutes } = settled(10);
    service.set(idOf(4), { listedAs: { type: "quarry blast" } });
    let poll = pollGeonet(service, at(minutes + 10), last);
    expect(poll.items).toEqual([idOf(4)]);
    expect(poll.inForce.has(idOf(4))).toBe(true);
    poll = pollGeonet(service, at(minutes + 20), poll);
    expect(poll.items).toEqual([]);
    service.set(idOf(4), { type: "quarry blast", clock: clock(minutes + 25), ...UNNAMED });
    poll = pollGeonet(service, at(minutes + 70), poll);
    expect(poll.out.ended).toEqual([idOf(4)]);
  });

  it("is not made up of two revisions where its detail is missing", () => {
    const { service, last, minutes } = settled(10);
    service.set(idOf(4), { magnitude: 3, clock: clock(minutes + 5), detailed: false });
    let poll = pollGeonet(service, at(minutes + 10), last);
    poll = pollGeonet(service, at(minutes + 20), poll);
    expect(poll.items).toEqual([idOf(4)]);
    expect(situation(poll, idOf(4))).toBeUndefined();
    service.set(idOf(4), { detailed: true });
    poll = pollGeonet(service, at(minutes + 30), poll);
    expect(situation(poll, idOf(4))).toMatchObject({ details: { magnitude: { value: 3 } } });
  });
});

describe("a list that says less than it should", () => {
  /** A poll of 20 events that were read, with what the catalogue answers changed. */
  const answering = (body: (text: string) => string | undefined) => {
    const { service, last, minutes } = settled(20);
    const answer = service.answer.bind(service);
    service.answer = (operation, args, now) => {
      const given = answer(operation, args, now);
      if (operation !== "window" || given.body === undefined) return given;
      const text = body(given.body.toString());
      return text === undefined ? { status: 204 } : { status: 200, body: Buffer.from(text) };
    };
    return pollGeonet(service, at(minutes + 10), last);
  };
  const rows = (change: (row: string, n: number) => string) => (text: string) =>
    text
      .split("\n")
      .map((row, n) => (n === 0 || row === "" ? row : change(row, n)))
      .join("\n");
  /** The cells in the opposite order, those of the header as well. */
  const turned = (text: string) =>
    text
      .split("\n")
      .map((row) => row.replace("#", "").split("|").reverse().join("|"))
      .join("\n");

  it.each([
    ["nothing", () => undefined, 0],
    ["no header", (text: string) => text.split("\n").slice(1).join("\n"), 0],
    ["a page", () => "<html>maintenance</html>", 0],
    ["the same with a mark before it", (text: string) => `\uFEFF${text}`, 0],
    ["no type", rows((row) => row.replace(/[^|]*$/, "")), 20],
    ["no magnitude", rows((row) => row.replace(/\|MLv\|[^|]*/, "|MLv|")), 20],
    ["three columns", rows((row) => row.split("|").slice(0, 3).join("|")), 20],
    ["the columns in another order", turned, 20],
    ["half of it", (text: string) => text.split("\n").slice(0, 11).join("\n"), 10],
    ["a line without an id", rows((row, n) => (n === 1 ? row.replace(/^[^|]*/, "?") : row)), 1],
  ])("ends and loses nothing: %s", (_, body, asked) => {
    const poll = answering(body);
    expect(poll.items).toHaveLength(asked);
    expect(poll.out.ended).toEqual([]);
    expect(poll.inForce.size).toBe(20);
    expect(Object.keys(stateOf(poll).events)).toHaveLength(20);
  });

  it("is told to the operator where it is none", () => {
    expect(answering(() => "<html>maintenance</html>").lacks).toMatch(/could not be read/);
    expect(answering(() => undefined).lacks).toBeUndefined();
  });
});

describe("the list of what changed, without that of the whole 72 hours", () => {
  const without = (service: GeonetService, whole: () => ReturnType<GeonetService["answer"]>) => {
    const answer = service.answer.bind(service);
    service.answer = (operation, args, now) =>
      operation === "window" && args["updated"] === undefined
        ? whole()
        : answer(operation, args, now);
    return () => {
      service.answer = answer;
    };
  };
  const page = () => ({ status: 200, body: Buffer.from("<html>maintenance</html>") });
  const none = () => ({ status: 204 });

  it.each([
    ["which is a page", page],
    ["which is empty", none],
  ])("has only the changed event asked for: %s", (_, whole) => {
    const { service, last, minutes } = settled(20);
    service.set(idOf(5), { magnitude: 3, clock: clock(minutes + 5) });
    const restore = without(service, whole);
    const poll = pollGeonet(service, at(minutes + 10), last);
    expect(poll.items).toEqual([idOf(5)]);
    expect(Object.values(stateOf(poll).events).filter(({ again }) => again)).toEqual([]);
    expect(poll.inForce.size).toBe(20);
    restore();
    expect(pollGeonet(service, at(minutes + 20), poll).items).toEqual([]);
  });

  it("leaves the magnitude below which events are left out as it was, and says so", () => {
    const service = serviceOf(600);
    const first = pollGeonet(service, at(0));
    const { floor } = stateOf(first);
    expect(floor).toBeGreaterThan(1);
    service.set(idOf(599), { magnitude: 4, clock: clock(5) });
    without(service, page);
    const poll = pollGeonet(service, at(10), first);
    expect(stateOf(poll).floor).toBe(floor);
    expect(poll.lacks).toMatch(/^some earthquakes .* could not be read$/);
  });
});

describe("an event whose answers do not fit together", () => {
  const ID = "nz-geonet-quakes";
  /** Has the service answer `operation` about the events with what `change` makes of it. */
  const spoil = (
    service: GeonetService,
    ids: readonly string[],
    operation: string,
    change: (body: string) => string,
  ) => {
    const answer = service.answer.bind(service);
    service.answer = (asked, args, now) => {
      const given = answer(asked, args, now);
      return asked === operation && ids.includes(String(args["item"])) && given.body
        ? { ...given, body: Buffer.from(change(given.body.toString())) }
        : given;
    };
    return () => {
      service.answer = answer;
    };
  };
  const faults: [string, string, (body: string) => string][] = [
    // One of GeoNet's two systems has the revision some minutes before the other.
    [
      "a solution of another revision",
      "solution",
      (b) =>
        b.replace(
          /(<(?:creationTime|scs:modificationTime)[^>]*>2026-11-\d\dT\d\d:\d\d:)\d\d/g,
          "$159",
        ),
    ],
    ["a detail nobody can read", "detail", (b) => b.replaceAll('"depth":', '"depth":"x","was":')],
    ["a history nobody can read", "history", () => "{}"],
    ["a solution nobody can read", "solution", () => "<quakeml/>"],
  ];

  it.each(faults)("waits alone for the next poll: %s", (_, operation, change) => {
    drainSkipped(ID);
    const service = serviceOf(20);
    const mend = spoil(service, [idOf(7)], operation, change);
    const first = pollGeonet(service, at(0));
    expect(first.inForce.size).toBe(19);
    expect(stateOf(first).events[idOf(7)]).toBeUndefined();
    expect(drainSkipped(ID)).toEqual({ malformed: 1 });
    mend();
    const next = pollGeonet(service, at(10), first);
    expect(next.items).toEqual([idOf(7)]);
    expect(next.inForce.size).toBe(20);
    expect(drainSkipped(ID)).toEqual({});
  });

  it.each(faults)("leaves its record as it was: %s", (_, operation, change) => {
    const { service, last, minutes } = settled(20);
    const before = stateOf(last).events[idOf(7)];
    service.set(idOf(7), { magnitude: 2.9, clock: clock(minutes + 5) });
    service.set(idOf(8), { magnitude: 2.8, clock: clock(minutes + 5) });
    const mend = spoil(service, [idOf(7)], operation, change);
    const poll = pollGeonet(service, at(minutes + 10), last);
    expect(poll.out.ended).toEqual([]);
    expect(situation(poll, idOf(7))).toBeUndefined();
    expect(poll.inForce.get(idOf(7))).toBe(last.inForce.get(idOf(7)));
    expect(stateOf(poll).events[idOf(7)]).toMatchObject(before!);
    expect(situation(poll, idOf(8))).toMatchObject({ details: { magnitude: { value: 2.8 } } });
    mend();
    // Asked again although no list names it any more.
    service.set(idOf(7), UNNAMED);
    const next = pollGeonet(service, at(minutes + 20), poll);
    expect(next.items).toEqual([idOf(7)]);
    expect(situation(next, idOf(7))).toMatchObject({ details: { magnitude: { value: 2.9 } } });
  });

  it("costs the recent list no other event", () => {
    const service = serviceOf(20);
    const answer = service.answer.bind(service);
    service.answer = (operation, args, now) => {
      const given = answer(operation, args, now);
      if (operation !== "recent") return given;
      const list = JSON.parse(given.body!.toString()) as { features: { properties: object }[] };
      Object.assign(list.features[3]!.properties, { depth: "deep" });
      return { ...given, body: Buffer.from(JSON.stringify(list)) };
    };
    expect(pollGeonet(service, at(0)).inForce.size).toBe(20);
  });

  it("fails the poll once it is most of what was read", () => {
    const service = serviceOf(20);
    const ids = Array.from({ length: 12 }, (_, n) => idOf(n));
    spoil(service, ids, "history", () => "{}");
    expect(() => pollGeonet(service, at(0))).toThrow(/^GeoNet: 12 of 20 events cannot be read: /);
    drainSkipped(ID);
  });
});

describe("2,000 events in three days", { timeout: 60_000 }, () => {
  /** A great quake at the first poll and its aftershocks: fewer by the hour, ten times fewer a magnitude. */
  const sequence = () => {
    const quakes = quakesBefore(at(0), 170);
    for (let n = 0; n < 2000; n++) {
      const hours = 73 ** ((n + 0.5) / 2000) - 1;
      // Spread evenly over the order of time, so that every hour has its strong ones.
      const share = ((n * 0.6180339887) % 1) * 0.999 + 0.001;
      quakes.push({
        id: `2026p${500_000 + n}`,
        time: clock(hours * 60),
        clock: clock(hours * 60 + 3),
        magnitude: Math.round((1 - Math.log10(share)) * 100) / 100,
        type: "earthquake",
      });
    }
    return new GeonetService([
      ...quakes,
      { id: "2026p499999", time: clock(0), clock: clock(3), magnitude: 7.8, type: "earthquake" },
    ]);
  };

  it("leave the weakest out, say so, and bring them back one way only", () => {
    const service = sequence();
    let poll: Polled | undefined;
    const followed = new Set<string>();
    const entered = new Map<string, number>();
    const floors: (number | undefined)[] = [undefined];
    // Every twenty minutes for four hours, then every eight hours until a week is over.
    const minutes = [
      ...Array.from({ length: 13 }, (_, n) => n * 20),
      ...Array.from({ length: 21 }, (_, n) => (n + 1) * 480),
    ];
    for (const minute of minutes) {
      const before = poll;
      poll = pollGeonet(service, at(minute), before);
      const { events, floor } = stateOf(poll);
      expect(poll.requests).toBeLessThanOrEqual(3 + 3 * 48);
      expect(poll.out.ended).toEqual([]);
      expect(Object.keys(events).length).toBeLessThanOrEqual(GEONET_MAX_EVENTS + 48);
      for (const id of Object.keys(events))
        if (!followed.has(id)) entered.set(id, (entered.get(id) ?? 0) + 1);
      followed.clear();
      for (const id of Object.keys(events)) followed.add(id);
      // No published record goes before its time.
      for (const [id, until] of before?.inForce ?? [])
        if (Date.parse(until) > Date.parse(at(minute))) expect(poll.inForce.has(id)).toBe(true);
      if (floor !== floors.at(-1)) floors.push(floor);
      expect(poll.lacks === undefined).toBe(floor === undefined);
      if (minute === 72 * 60)
        expect(poll.lacks).toMatch(
          /^1[56]\d\d of 2000 earthquakes of the last 72 hours are left out, all below magnitude 1\.\d, /,
        );
    }
    expect(Math.max(...entered.values())).toBeLessThanOrEqual(2);
    expect(service.quakes.size).toBeGreaterThan(2000);
    const highest = floors.indexOf(Math.max(...floors.map((floor) => floor ?? 0)));
    const rising = floors.slice(1, highest + 1) as number[];
    const falling = floors.slice(highest, -1) as number[];
    expect(rising).toEqual([...rising].sort((a, b) => a - b));
    expect(falling).toEqual([...falling].sort((a, b) => b - a));
    expect(floors.at(-1)).toBeUndefined();
    expect(stateOf(poll!)).toEqual({ events: {} });
  });

  it("have the strongest read first by an instance that starts among them", () => {
    const service = sequence();
    const first = pollGeonet(service, at(71 * 60));
    expect(first.items).toContain("2026p499999");
    const weakest = Math.min(...first.items.map((id) => service.quakes.get(id)!.magnitude));
    expect(weakest).toBeGreaterThan(1.6);
    let poll = first;
    let polls = 1;
    for (; poll.items.length > 0; polls++) poll = pollGeonet(service, at(71 * 60 + polls), poll);
    expect(polls).toBeLessThanOrEqual(13);
    expect(poll.inForce.size).toBeGreaterThan(380);
  });

  it("do not come and go while their number keeps about the limit", () => {
    const service = new GeonetService(
      quakesBefore(at(0), 520).map((q, n) => ({ ...q, magnitude: n < 20 ? 1.5 : 3 })),
    );
    const first = pollGeonet(service, at(0));
    expect(first.lacks).toMatch(/^20 of 520 .* below magnitude 1\.6/);
    for (let n = 0; n < 15; n++) service.quakes.delete(idOf(n));
    const second = pollGeonet(service, at(1), first);
    expect(second.lacks).toMatch(/^5 of 505 .* below magnitude 1\.6/);
    for (let n = 100; n < 300; n++) service.quakes.delete(idOf(n));
    expect(pollGeonet(service, at(2), second).lacks).toBeUndefined();
  });

  it("are asked for fewer at once where each is felt by hundreds of stations", () => {
    const service = serviceOf(40);
    const answer = service.answer.bind(service);
    service.answer = (operation, args, now) => {
      const given = answer(operation, args, now);
      const body = given.body && Buffer.concat([given.body, Buffer.alloc(700_000, "\n")]);
      return operation === "solution" && body ? { ...given, body } : given;
    };
    const first = pollGeonet(service, at(0));
    expect(first.items).toHaveLength(16);
    expect(first.bytes).toBeLessThan(GEONET_ACQUISITION.totalBytes);
    const second = pollGeonet(service, at(10), first);
    expect(new Set([...first.items, ...second.items]).size).toBe(32);
  });

  it("do not hide that a weak one already published ended", () => {
    const service = sequence();
    let poll = pollGeonet(service, at(0));
    for (let n = 1; n <= 24; n++) poll = pollGeonet(service, at(n * 10), poll);
    const { events, floor } = stateOf(poll);
    const weak = [...poll.inForce.keys()].filter((id) => events[id] === undefined);
    expect(weak.length).toBeGreaterThan(3);
    for (const id of weak) expect(service.quakes.get(id)!.magnitude).toBeLessThan(floor!);
    service.set(weak[0]!, { type: "quarry blast", clock: clock(245) });
    service.set(weak[1]!, { quality: "deleted", listed: false, clock: clock(245) });
    service.set(weak[2]!, { magnitude: 4.4, clock: clock(245) });
    const next = pollGeonet(service, at(250), poll);
    expect(next.out.ended!.sort()).toEqual([weak[0], weak[1]].sort());
    expect(situation(next, weak[2]!)).toMatchObject({ details: { magnitude: { value: 4.4 } } });
    expect(next.items).not.toContain(weak[3]);
  });
});

describe("what is kept between polls", () => {
  it("brings every record back after an outage ended them, without asking for one", () => {
    const { service, last, minutes } = settled(60);
    const poll = pollGeonet(service, at(minutes + 120), { ...last, inForce: new Map() });
    expect(poll.items).toEqual([]);
    expect(poll.inForce.size).toBeGreaterThan(55);
  });

  it("ends with the 72 hours an event is shown", () => {
    const { service, last, minutes } = settled(60);
    expect(Object.keys(stateOf(last).events)).toHaveLength(60);
    const half = pollGeonet(service, at(minutes + 36 * 60), last);
    expect(Object.keys(stateOf(half).events).length).toBe(half.inForce.size);
    expect(half.inForce.size).toBeLessThan(35);
    expect(half.items).toEqual([]);
    const none = pollGeonet(service, at(minutes + 72 * 60), half);
    expect(stateOf(none)).toEqual({ events: {} });
    expect(none.items).toEqual([]);
  });
});
