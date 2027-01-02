import { describe, expect, it } from "vitest";
import {
  checkTurnover,
  noteNews,
  SeriesHeldBack,
  type TurnoverState,
} from "../observation-turnover.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-10-01T00:30:00.000Z");
const SERIES_BYTES = 2000;
const PRODUCT = "traffic.speed";

const named = (n: number, prefix = "s", from = 0) =>
  Array.from({ length: n }, (_, i) => `${prefix}${from + i}`);

/** One source as its stored series and the guard's memory are, polled with lists of station ids. */
class Source {
  state: TurnoverState | undefined;
  /** When the reading of each stored series expires, and the description it has. */
  rows = new Map<string, { until: number; template: string }>();
  written = 0;
  error: string | undefined;

  constructor(
    readonly options: { freshMs?: number; complete?: boolean; maxActive?: number } = {},
  ) {}

  /** Whether the poll is published. What it stored is rolled back where it is not. */
  poll(
    at: number,
    ids: readonly string[],
    {
      template = "t",
      bytes = SERIES_BYTES,
      complete = this.options.complete ?? true,
      confirmed = false,
    }: { template?: string; bytes?: number; complete?: boolean; confirmed?: boolean } = {},
  ): boolean {
    const until = at + (this.options.freshMs ?? 30 * MINUTE);
    const news: string[] = [];
    const tally = { births: 0, overlap: 0, revisions: 0, retired: 0, active: 0, before: 0 };
    tally.before = this.rows.size;
    const rows = new Map(this.rows);
    for (const id of ids) {
      const known = rows.get(id);
      if (known) tally.overlap++;
      else tally.births++;
      if (known && known.template !== template) tally.revisions++;
      if (known?.template !== template) noteNews(news, known ? `${id} ${template}` : id);
      rows.set(id, { until, template });
    }
    for (const row of rows.values()) if (row.until > at) tally.active++;
    const changed = tally.births + tally.revisions;
    if (changed === 0) {
      this.rows = rows;
      return true;
    }
    this.error = undefined;
    try {
      this.state = checkTurnover(this.state, {
        at,
        complete,
        stable: true,
        confirmed,
        maxActive: this.options.maxActive ?? 1_000_000,
        bytes: changed * bytes,
        news,
        products: { [PRODUCT]: tally },
      });
    } catch (error) {
      if (!(error instanceof SeriesHeldBack)) throw error;
      // As the database gives it back to the next poll, or to another process.
      this.state = JSON.parse(JSON.stringify(error.state)) as TurnoverState;
      this.error = error.message;
      return false;
    }
    this.rows = rows;
    this.written += changed;
    return true;
  }

  /** Polls every five minutes until one is published, and says how many minutes that took. */
  until(at: number, ids: (poll: number) => readonly string[], mostMs = 48 * HOUR) {
    for (let n = 0; n * 5 * MINUTE <= mostMs; n++)
      if (this.poll(at + n * 5 * MINUTE, ids(n))) return n * 5;
    return Number.POSITIVE_INFINITY;
  }

  /** The sweep deletes what expired longer ago than this. */
  sweep(at: number, olderMs: number) {
    for (const [id, { until }] of this.rows) if (until < at - olderMs) this.rows.delete(id);
  }
}

describe("growth and recovery get in by themselves", () => {
  it("lets in the rest of a network that was mostly away at its first poll", () => {
    const source = new Source();
    expect(source.poll(START, named(10))).toBe(true);
    expect(source.until(START + 5 * MINUTE, () => named(1000))).toBe(10);
    expect(source.rows.size).toBe(1000);
    // Its size is what counts from now on.
    expect(source.poll(START + HOUR, named(1040))).toBe(true);
  });

  it("lets it in while it is still coming back station by station", () => {
    const source = new Source();
    source.poll(START, named(10));
    let held = 0;
    for (let n = 1; n <= 200; n++)
      if (!source.poll(START + n * 5 * MINUTE, named(10 + 5 * n))) held++;
    expect(source.rows.size).toBe(1010);
    expect(held).toBeLessThan(10);
  });

  it("judges a network that grew slowly by the size it has", () => {
    const source = new Source();
    source.poll(START, named(10));
    let at = START;
    for (let day = 1; day <= 200; day++) {
      at += 24 * HOUR;
      expect(source.poll(at, named(10 + 5 * day)), `day ${day}`).toBe(true);
    }
    // A tenth of 1010 stations is replaced in one day.
    expect(source.poll(at + 25 * HOUR, [...named(909), ...named(101, "new")])).toBe(true);
    // A new notice of its publisher describes every station anew.
    const notice = [...source.rows.keys()];
    expect(source.poll(at + 51 * HOUR, notice, { template: "u" })).toBe(true);
  });

  it("takes stations back at once after an outage in which everything expired", () => {
    for (const days of [1, 10, 100]) {
      const source = new Source();
      source.poll(START, named(10));
      source.until(START + 5 * MINUTE, () => named(400));
      const back = START + days * 24 * HOUR;
      source.sweep(back, 35 * 24 * HOUR);
      expect(source.poll(back, named(400)), `${days} days`).toBe(true);
    }
  });

  it("does not count an outage that comes and goes against the stations it takes along", () => {
    const source = new Source({ freshMs: 4 * MINUTE });
    source.poll(START, named(1000));
    for (let n = 1; n <= 100; n++)
      expect(source.poll(START + n * 10 * MINUTE, named(n % 2 ? 10 : 1000))).toBe(true);
  });

  it("lets a feed that never lists everything grow", () => {
    const source = new Source({ complete: false });
    source.poll(START, named(50));
    expect(source.until(START + 5 * MINUTE, () => named(1000))).toBe(10);
    // Each station reports with every fifth poll only.
    const rare = new Source({ complete: false });
    rare.poll(START, named(200));
    let at = START;
    for (let n = 1; n <= 30; n++) {
      at += 5 * MINUTE;
      rare.poll(at, named(200, "s", 200 * (n % 5)));
    }
    expect(rare.rows.size).toBe(1000);
  });

  it("does not trip over small numbers", () => {
    const source = new Source();
    source.poll(START, named(3));
    expect(source.poll(START + 5 * MINUTE, named(5))).toBe(true);
    expect(source.poll(START + 10 * MINUTE, named(60))).toBe(true);
    const partial = new Source({ complete: false });
    partial.poll(START, named(1));
    for (let n = 2; n <= 90; n++)
      expect(partial.poll(START + n * 5 * MINUTE, named(n)), `${n} stations`).toBe(true);
    // Nor over a small feed that describes its stations anew every hour.
    for (let n = 1; n <= 20; n++)
      expect(source.poll(START + n * HOUR, named(15), { template: `t${n}` })).toBe(true);
  });
});

describe("a renamed network", () => {
  it("gets in once three polls over ten minutes have named the same stations", () => {
    const source = new Source();
    source.poll(START, named(500));
    expect(source.poll(START + 1 * MINUTE, named(500, "r"))).toBe(false);
    for (let n = 2; n <= 10; n++)
      expect(source.poll(START + n * MINUTE, named(500, "r")), `minute ${n}`).toBe(false);
    expect(source.poll(START + 11 * MINUTE, named(500, "r"))).toBe(true);
    // It is measured anew from there, and another rename is held back like the first.
    expect(source.poll(START + 12 * MINUTE, named(501, "r"))).toBe(true);
    expect(source.poll(START + 20 * MINUTE, named(500, "q"))).toBe(false);
  });

  it.each([
    ["some ms early", [6, 2, 1], [false, false, true]],
    ["ten seconds early", [10_000, 4_000, 0], [false, false, true]],
    ["more than a timer is late by", [10_001, 4_000, 0], [false, false, false]],
  ])("gets in with the third of polls five minutes apart whose last is %s", (_by, late, polls) => {
    const source = new Source();
    source.poll(START, named(500));
    const at = (n: number) => START + n * 5 * MINUTE + late[n - 1]!;
    expect([1, 2, 3].map((n) => source.poll(at(n), named(500, "r")))).toEqual(polls);
  });

  it("needs three polls however far apart they are", () => {
    const source = new Source({ freshMs: 48 * HOUR });
    source.poll(START, named(500));
    const polls = [1, 2, 3].map((n) => source.poll(START + n * 24 * HOUR, named(500, "r")));
    expect(polls).toEqual([false, false, true]);
  });

  it("gets in although some stations come and go with every poll", () => {
    const source = new Source();
    source.poll(START, named(500));
    const seen = (n: number) => named(500, "r").filter((_, i) => (i + n) % 10 !== 0);
    expect(source.until(START + 5 * MINUTE, seen)).toBe(10);
  });

  it("gets in at once where the same change of its places was confirmed already", () => {
    const source = new Source();
    source.poll(START, named(500));
    expect(source.poll(START + MINUTE, named(500, "r"), { confirmed: true })).toBe(true);
  });

  it("is not taken for the old one by a wrong file that is served once", () => {
    const source = new Source();
    source.poll(START, named(500));
    expect(source.poll(START + 5 * MINUTE, named(500, "x"))).toBe(false);
    for (let n = 2; n < 10; n++) expect(source.poll(START + n * 5 * MINUTE, named(500))).toBe(true);
    expect(source.poll(START + 60 * MINUTE, named(500, "x"))).toBe(false);
    expect(source.rows.size).toBe(500);
  });
});

describe("new ids all the time stay out", () => {
  for (const complete of [true, false])
    for (const freshMin of [1, 30, 24 * 60])
      it(`with every poll, for as long as it goes on (${complete ? "whole" : "partial"} lists, fresh for ${freshMin} minutes)`, () => {
        const source = new Source({ complete, freshMs: freshMin * MINUTE });
        source.poll(START, named(150));
        const first = source.written;
        let published = 0;
        for (let n = 1; n <= 5 * 288; n++)
          if (source.poll(START + n * 5 * MINUTE, named(150, `p${n}/`))) published++;
        // A feed that lists a part each time may bring as many again once a day.
        expect(published).toBeLessThanOrEqual(complete ? 0 : 1);
        expect(source.written - first).toBeLessThanOrEqual(150);
      });

  it("lets in a few sets a day at most where they last for an hour", () => {
    for (const complete of [true, false]) {
      const source = new Source({ complete, freshMs: 20 * MINUTE });
      source.poll(START, named(200));
      const first = source.written;
      for (let n = 1; n <= 5 * 288; n++)
        source.poll(START + n * 5 * MINUTE, named(200, `h${Math.floor(n / 12)}/`));
      const aDay = (source.written - first) / 5 / 200;
      expect(aDay).toBeGreaterThan(0);
      expect(aDay).toBeLessThanOrEqual(complete ? 4.5 : 9);
    }
  });

  it("bounds new descriptions of the same stations in the same way", () => {
    const source = new Source({ freshMs: 24 * HOUR });
    source.poll(START, named(200));
    const first = source.written;
    for (let n = 1; n <= 3 * 288; n++)
      source.poll(START + n * 5 * MINUTE, named(200), { template: `t${n}` });
    expect((source.written - first) / 3 / 200).toBeLessThanOrEqual(5);
    // One that lasts gets in, also where it takes far more room than the ones before it.
    const larger = new Source({ freshMs: 24 * HOUR });
    larger.poll(START, named(1000));
    const poll = (n: number) =>
      larger.poll(START + n * 5 * MINUTE, named(1000), { template: "lines", bytes: 40_000 });
    expect([1, 2, 3].map(poll)).toEqual([false, false, true]);
  });

  it("remembers no more than it needs, and no id", () => {
    const source = new Source({ complete: false });
    source.poll(START, named(2000, "secret-station-"));
    for (let n = 1; n <= 300; n++)
      source.poll(START + n * 5 * MINUTE, named(2000, `secret-station-${n}/`));
    const text = JSON.stringify(source.state);
    expect(text).not.toContain("secret");
    expect(text.length).toBeLessThan(64_000);
    expect(source.state!.hours.length).toBeLessThanOrEqual(25);
  });
});

describe("what it says while it holds something back", () => {
  it("names what came, why it waits and when it goes on", () => {
    const source = new Source();
    source.poll(START, named(10));
    source.poll(START + 5 * MINUTE, named(1000));
    expect(source.error).toBe(
      "held back: 990 new series of traffic.speed within a day, and up to 100 pass at once. " +
        "This poll brings 990 new ones and has 10 of the 10 known before. " +
        "It is published by itself once most of what is new came in 3 polls over at least 10 minutes. " +
        "So far it came in 1, the first at 2026-10-01T00:35:00.000Z. What is stored stands until it expires",
    );
    source.poll(START + 10 * MINUTE, named(1000));
    expect(source.error).toContain("So far it came in 2, the first at 2026-10-01T00:35:00.000Z");
  });

  it("says so where every poll brings others", () => {
    const source = new Source();
    source.poll(START, named(300));
    source.poll(START + 5 * MINUTE, named(300, "a"));
    source.poll(START + 10 * MINUTE, named(300, "b"));
    expect(source.error).toContain("300 of 300 series of traffic.speed replaced within a day");
    expect(source.error).toContain("Each poll so far brought other ones");
    expect(source.error).toContain("renewsIds");
  });

  it("says when the next change of a day may follow", () => {
    const source = new Source({ freshMs: 20 * MINUTE });
    source.poll(START, named(300));
    let n = 0;
    for (const set of ["a", "b", "c", "d"]) {
      source.until(START + ++n * HOUR, () => named(300, set));
      expect(source.error).toBeUndefined();
    }
    expect(source.until(START + 5 * HOUR, () => named(300, "e"), HOUR)).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(source.error).toContain("4 such changes were published within a day");
    expect(source.error).toContain("The next can follow after 2026-10-02T02:00:00.000Z");
    expect(source.poll(Date.parse("2026-10-02T02:00:01.000Z"), named(300, "e"))).toBe(true);
  });

  it("names the limit that no waiting changes", () => {
    const source = new Source({ maxActive: 500 });
    source.poll(START, named(400));
    source.poll(START + 5 * MINUTE, named(600));
    expect(source.error).toMatch(/600 series.*500.*OPENCONDITIONS_MAX_OBSERVATIONS_PER_POLL/);
    expect(source.error).not.toContain("by itself");
  });
});

it("goes on after a clock that ran far ahead is right again", () => {
  const source = new Source({ complete: false });
  source.poll(START + 400 * 24 * HOUR, named(300));
  expect(source.until(START, () => named(1000))).toBe(10);
  expect(source.state!.hours.every(({ hour }) => hour * HOUR <= START + HOUR)).toBe(true);
});
