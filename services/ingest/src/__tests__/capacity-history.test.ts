import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { expect, it } from "vitest";
import { answerKeys, readingDigest, requestDigest } from "../acquisition/execution.js";
import { type EstimateContext, estimateCapacity, overCapacity } from "../capacity/estimate.js";
import type { FeedMeasured, InstanceMeasured } from "../capacity/measured.js";
import { laneLayout } from "../importers/lanes.js";
import { testFeed } from "./helpers/catalog.js";
import { flowFeed } from "./helpers/flow-poll.js";

/**
 * The history of whole networks built up day by day in numbers: what the tables hold
 * is what PostgreSQL would say of them, a day of samples leaving with its partition and
 * the room of deleted summaries staying with their table.
 */
const ROWS = { latest: 1000, sample: 200, hour: 400, record: 1000 };
const BASE = 1e9;
const SAMPLES_A_DAY = 1440;
const HOURLY_DAYS = 35;
const SAMPLE_BYTES = ROWS.sample * SAMPLES_A_DAY;
const HOUR_BYTES = ROWS.hour * 24;

const flow = (id: string): CatalogFeed => ({ ...flowFeed(["speeds", "history"]), id });
/** What a network of this many sites takes once it reaches as far back as it is kept. */
const full = (sites: number, hourlyDays = HOURLY_DAYS) =>
  sites * (SAMPLE_BYTES * (49 / 24) + HOUR_BYTES * hourlyDays);

const facts = (feed: CatalogFeed, sites: number): FeedMeasured => ({
  polls: 300,
  requests: { low: 1, mean: 1, high: 1 },
  receivedBytes: { low: 1000, mean: 1000, high: 1000 },
  walBytes: { low: 1000, mean: 1000, high: 1000 },
  records: sites,
  derived: 0,
  series: sites ? [{ property: "traffic.speed", component: false, series: sites }] : [],
  qualification: {
    reading: readingDigest(feed),
    role: "primary",
    generation: 1,
    state: "qualified",
    failures: 0,
    unfinished: false,
    sample: {
      requestDigest: requestDigest(feed),
      transfers: {
        commonBytes: 0,
        commonRequests: 0,
        byRole: {
          main: { key: answerKeys(feed)["main"]!, bytes: 1000, requests: 1, cadenceSec: 60 },
        },
      },
      series: [{ property: "traffic.speed", component: false, series: sites }],
      bytes: 1000,
      wal: 1000,
      outputs: sites,
      durationMs: 1000,
    },
  },
});

/** What is stored of a network that was polled from day `from` up to `until`, on day `now`. */
function stored(sites: number, now: number, from = 0, until = now) {
  const span = (days: number) => Math.max(0, Math.min(now, until) - Math.max(from, now - days));
  return {
    sample: sites * SAMPLE_BYTES * span(49 / 24),
    hour: sites * HOUR_BYTES * span(HOURLY_DAYS),
  };
}

const sum = (parts: { sample: number; hour: number }[]) =>
  parts.reduce((a, b) => ({ sample: a.sample + b.sample, hour: a.hour + b.hour }), {
    sample: 0,
    hour: 0,
  });

/** The instance as its feeds and its tables are, and what the preview of one change to it says. */
function preview(
  sites: Record<string, number>,
  history: { sample: number; hour: number },
  databaseBytes: number,
  { adds = [], hourlyDays = HOURLY_DAYS }: { adds?: CatalogFeed[]; hourlyDays?: number } = {},
) {
  const feeds = Object.keys(sites).map(flow);
  const measured: InstanceMeasured = {
    feeds: new Map(feeds.map((feed) => [feed.id, facts(feed, sites[feed.id]!)])),
    rows: ROWS,
    databaseBytes: BASE + history.sample + history.hour,
    history,
  };
  const ctx: EstimateContext = {
    registry: productionRegistry(),
    lanes: laneLayout(2048),
    capacity: { databaseBytes, reserveBytes: 1e8, maintenanceBytes: 1e8 },
    hourlyDays,
  };
  const now = new Map(feeds.map((feed) => [feed.id, feed]));
  const before = estimateCapacity(feeds, now, measured, ctx);
  const after = estimateCapacity([...feeds, ...adds], now, measured, ctx);
  return { needs: before.headroom.requiredBytes, refused: overCapacity(after, before), before };
}
const small = testFeed({ id: "lu-small-events" });
/** The reserve, the maintenance and the working space of two small polls. */
const SPARE = 2.1e8;

it("counts the history of a feed once, from its first day to long after it has built up", () => {
  const sites = 2000;
  const fits = BASE + full(sites) + SPARE;
  for (const day of [0.01, 1, 2, 5, 20, 34, 35, 36, 60, 400]) {
    const held = stored(sites, day);
    const { needs, refused } = preview({ flow: sites }, held, fits, { adds: [small] });
    expect(refused, `day ${day}`).toEqual([]);
    expect(needs / (BASE + full(sites) + 2e8), `day ${day}`).toBeCloseTo(1, 1);
    // A limit it does not fit is no more enough on the last day than on the first.
    const tight = preview({ flow: sites }, held, fits - 3e8, { adds: [small] });
    expect(tight.refused, `day ${day}`).toHaveLength(1);
  }
});

it("counts what each of several feeds in the same tables has still to come", () => {
  const sites = { old: 1500, young: 1000 };
  const needs = BASE + full(2500) + 2e8;
  for (const day of [40, 41, 45, 60, 75, 100]) {
    const held = sum([stored(1500, day), stored(1000, day, 40)]);
    expect(preview(sites, held, 1e12).needs / needs, `day ${day}`).toBeCloseTo(1, 1);
  }
});

it("takes the place of a deselected feed's history for that of the next one", () => {
  // The large one was deselected on day 40, and its summaries leave day by day.
  const left = (day: number) => stored(2000, day, 0, 40);
  for (const day of [40, 50, 74]) {
    // The file keeps the size it had, whatever was deleted in it.
    const held = { sample: left(day).sample, hour: left(40).hour };
    const db = BASE + held.sample + held.hour;
    const one = preview({ next: 1000 }, held, 1e12);
    expect(one.needs - db - 2e8, `day ${day}`).toBeLessThan(full(1000) - held.hour / 4);
    // One that needs more than was left still has the rest of it to come.
    const more = preview({ next: 6000 }, held, 1e12);
    expect(more.needs, `day ${day}`).toBeGreaterThan(BASE + full(6000) * 0.95);
  }
});

it("keeps samples and summaries apart, since neither has the other's room", () => {
  const held = { sample: 0, hour: full(4000) };
  const { needs } = preview({ flow: 1000 }, held, 1e12);
  expect(needs).toBeGreaterThan(BASE + held.hour + 1000 * SAMPLE_BYTES * 2);
});

it("follows a change of the days that summaries are kept", () => {
  const held = stored(1000, 100);
  const longer = preview({ flow: 1000 }, held, 1e12, { hourlyDays: 350 });
  expect(longer.needs / (BASE + full(1000, 350) + 2e8)).toBeCloseTo(1, 1);
  const shorter = preview({ flow: 1000 }, held, 1e12, { hourlyDays: 5 });
  expect(shorter.needs / (BASE + full(1000) + 2e8)).toBeCloseTo(1, 1);
});

it("warns of a selection that outgrows its limit, before its polls have to wait", () => {
  const said = (limit: number) =>
    preview({ flow: 2000 }, stored(2000, 1), limit).before.warnings.map(({ message }) => message);
  expect(said(BASE + full(2000) + SPARE)).toEqual([]);
  expect(said(BASE + full(2000) - 1e8)).toEqual([expect.stringContaining("still to come")]);
});
