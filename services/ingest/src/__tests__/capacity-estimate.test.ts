import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { describe, expect, it } from "vitest";
import {
  answerKeys,
  executionDigest,
  readAs,
  readBy,
  requestDigest,
  scheduleKey,
} from "../acquisition/execution.js";
import {
  type EstimateContext,
  estimateCapacity,
  feedCost,
  overCapacity,
  totalOf,
  uncertainCosts,
} from "../capacity/estimate.js";
import type { FeedMeasured, InstanceMeasured } from "../capacity/measured.js";
import { trialLimits } from "../capacity/sizing.js";
import { laneLayout } from "../importers/lanes.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { capacityLines } from "../ops/capacity-text.js";
import { repoFeed, testFeed } from "./helpers/catalog.js";
import { flowFeed } from "./helpers/flow-poll.js";

const ctx = (capacity: EstimateContext["capacity"] = {}): EstimateContext => ({
  registry: productionRegistry(),
  lanes: laneLayout(2048),
  capacity,
  hourlyDays: 35,
});
const ROWS = { latest: 2000, sample: 200, hour: 400, record: 5000 };
/** 100 sites with two lanes each, polled every minute. */
const MEASURED: FeedMeasured = {
  polls: 200,
  requests: { low: 1, mean: 1.5, high: 3 },
  receivedBytes: { low: 900, mean: 1000, high: 1200 },
  walBytes: { low: 7000, mean: 8000, high: 14_000 },
  durationMs: { low: 1500, mean: 2000, high: 9000 },
  records: 100,
  derived: 2,
  series: [
    { property: "traffic.speed", component: false, series: 100 },
    { property: "traffic.speed", component: true, series: 200 },
    { property: "traffic.volume", component: false, series: 100 },
    { property: "traffic.volume", component: true, series: 200 },
  ],
};
const measured = (over: Partial<InstanceMeasured> = {}): InstanceMeasured => ({
  feeds: new Map([[flowFeed().id, MEASURED]]),
  rows: ROWS,
  databaseBytes: 5e9,
  ...over,
});
const whole = flowFeed();

describe("what a feed takes to run", () => {
  it("leaves a tick to renew high-volume measurements before the seven-day limit", () => {
    const feed = repoFeed("fr-irve-charging");
    const week = 7 * 86_400;
    const clean = measured({ feeds: new Map() });
    const before = estimateCapacity([], new Map(), clean, ctx());
    const issues = (selected: CatalogFeed) =>
      overCapacity(estimateCapacity([selected], new Map(), clean, ctx()), before, [selected]);
    const all = (seconds: number) =>
      withSettings(feed, {
        ...DEFAULT_SETTINGS,
        cadence: { main: seconds, status: seconds, tariffs: seconds },
      });
    for (const seconds of [8 * 86_400, week, week - 60]) {
      expect(issues(all(seconds))).toMatchObject([
        { feed: feed.id, message: expect.stringContaining("qualification") },
      ]);
    }
    expect(issues(all(week - 3600))).toEqual([]);
    expect(
      issues(withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { tariffs: 8 * 86_400 } })),
    ).toEqual([]);
    // Only an answer about live status renews the measurement. Daily files cannot stand in for it.
    const slow = (cadence: Record<string, number>) =>
      issues(withSettings(feed, { ...DEFAULT_SETTINGS, cadence }));
    for (const status of [8 * 86_400, week, week - 60]) {
      expect(slow({ status })).toMatchObject([
        {
          feed: feed.id,
          message: expect.stringContaining("qualification"),
          remedy: expect.stringMatching(/interval of status at 601200 seconds or less/),
        },
      ]);
    }
    expect(slow({ status: week - 3600 })).toEqual([]);
    expect(slow({ main: 8 * 86_400, tariffs: 8 * 86_400 })).toEqual([]);
    expect(issues(repoFeed("at-9-vienna-parking"))).toEqual([]);
  });

  it("counts every interval where nothing is kept between polls", () => {
    const feed = { ...repoFeed("fr-irve-charging"), rawRetention: "none" as const };
    const clean = measured({ feeds: new Map() });
    const before = estimateCapacity([], new Map(), clean, ctx());
    const issues = (selected: CatalogFeed) =>
      overCapacity(estimateCapacity([selected], new Map(), clean, ctx()), before, [selected]);
    const slow = { ...DEFAULT_SETTINGS, cadence: { tariffs: 8 * 86_400 } };
    expect(issues(withSettings(feed, slow))).toMatchObject([
      { feed: feed.id, remedy: expect.stringContaining("main, status, tariffs") },
    ]);
    expect(issues(feed)).toEqual([]);
  });

  it("keeps a spent trial across a pacing edit only for the same reader and owner", () => {
    const feed = flowFeed();
    const paced = withSettings(feed, { ...DEFAULT_SETTINGS, options: { perMinute: 10 } });
    const prior: FeedMeasured = {
      ...MEASURED,
      qualification: {
        execution: executionDigest(feed),
        schedule: scheduleKey(feed),
        role: "primary",
        generation: 1,
        epoch: 0,
        state: "failed",
      },
    };
    const decision = { epoch: 0, generation: 2, delegated: false };
    const preview = (next = paced, approval = decision) =>
      feedCost(next, feed, prior, ROWS, {
        ...ctx(),
        approvals: new Map([[feed.id, approval]]),
      }).qualification;
    expect(preview()).toBe("failed");
    expect(preview(readBy(paced, "replacement"))).toBe("required");
    expect(preview({ ...paced, outputs: ["speeds"] })).toBe("required");
    expect(preview(paced, { ...decision, delegated: true })).toBe("required");
    expect(preview(paced, { ...decision, epoch: 1 })).toBe("required");
    expect(preview(paced, { ...decision, generation: 3 })).toBe("required");
  });

  it("plans a bounded large trial for the national IRVE files before receiving any bytes", () => {
    const feed = repoFeed("fr-irve-charging");
    const clean = measured({ feeds: new Map() });
    const before = estimateCapacity([], new Map(), clean, ctx());
    const after = estimateCapacity([feed], new Map(), clean, ctx());
    expect(after.feeds).toMatchObject([{ lane: "large", large: true, qualification: "required" }]);
    expect(after.headroom.stageBytes).toBeGreaterThan(152_000_000);
    expect(uncertainCosts(after, before, new Set())).toEqual([expect.stringContaining(feed.id)]);
  });

  it.each([900, 1800])(
    "reprices qualified IRVE at %i seconds while keeping both daily transfers",
    (status) => {
      const feed = repoFeed("fr-irve-charging");
      const edited = withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status } });
      const history: FeedMeasured = {
        polls: 0,
        records: 5,
        derived: 0,
        series: [],
        qualification: {
          execution: executionDigest(feed),
          schedule: scheduleKey(feed),
          role: "primary",
          generation: 1,
          epoch: 0,
          state: "qualified",
          sample: {
            requestDigest: requestDigest(feed),
            coldBytes: 152_100,
            growthBytes: 0,
            bytes: 152_100,
            wal: 100,
            outputs: 5,
            cadenceSec: 600,
            durationMs: 2000,
            transfers: {
              commonBytes: 0,
              commonRequests: 0,
              byRole: {
                status: {
                  key: answerKeys(feed)["status"]!,
                  bytes: 100,
                  requests: 1,
                  cadenceSec: 600,
                },
                main: {
                  key: answerKeys(feed)["main"]!,
                  bytes: 133_000,
                  requests: 1,
                  cadenceSec: 86400,
                },
                tariffs: {
                  key: answerKeys(feed)["tariffs"]!,
                  bytes: 19_000,
                  requests: 1,
                  cadenceSec: 86400,
                },
              },
            },
          },
        },
      };
      const replacement = feedCost(readBy(edited, "replacement"), feed, history, ROWS, ctx());
      expect(replacement.qualification).toBe("required");
      expect(replacement.recoveryBytes.basis).toBe("unknown");
      expect(replacement.downloadPerDay.high).toBe(152_000 + 100 * (86400 / status));
      const cost = feedCost(edited, feed, history, ROWS, ctx());
      expect(cost.qualification).toBe("qualified");
      expect(cost.recoveryBytes.expected).toBe(152_100);
      expect(cost.downloadPerDay.high).toBe(152_000 + 100 * (86400 / status));
      expect(cost.requestsPerDay.high).toBe(2 + 86400 / status);
      const slower = withSettings(edited, { ...DEFAULT_SETTINGS, cadence: { main: 2 * 86400 } });
      expect(feedCost(slower, feed, history, ROWS, ctx()).downloadPerDay.high).toBe(
        133_000 / 2 + 19_000 + 100 * (86400 / status),
      );
    },
  );

  it.each(["no-vegvesen-parking", "fi-fintraffic-flow"])(
    "requires a fresh trial when %s reads the interval",
    (id) => {
      const feed = repoFeed(id);
      const changed = withSettings(feed, {
        ...DEFAULT_SETTINGS,
        cadence: { main: feed.cadenceSec * 2 },
      });
      const prior: FeedMeasured = {
        ...MEASURED,
        qualification: {
          execution: executionDigest(feed),
          schedule: scheduleKey(feed),
          role: "primary",
          generation: 1,
          epoch: 0,
          state: "failed",
        },
      };
      expect(feedCost(changed, feed, prior, ROWS, ctx()).qualification).toBe("required");
    },
  );

  it("rests on this instance's own polls where there are any", () => {
    const cost = feedCost(whole, whole, MEASURED, ROWS, ctx({ deviceWriteFactor: 3 }));
    expect(cost.requestsPerDay).toEqual({
      low: 1440,
      expected: 2160,
      high: 4320,
      basis: "measured",
    });
    expect(cost.downloadPerDay).toMatchObject({ expected: 1.44e6, basis: "measured" });
    expect(cost.databaseWritesPerDay).toMatchObject({ low: 7000 * 1440, high: 14_000 * 1440 });
    expect(cost.deviceWritesPerDay).toMatchObject({ low: 21_000 * 1440, basis: "declared" });
    // A hundred sites for up to 49 hours of samples and five weeks of hours, over what stands.
    const standing = 100 * 5000 + 600 * 2000;
    expect(cost.storedBytes).toEqual({
      low: standing,
      high: standing + 100 * 2940 * 200 + 100 * 24 * 35 * 400,
      basis: "measured",
    });
    expect(cost.ageSec).toMatchObject({ high: 69, basis: "measured" });
    expect(cost.recoverySec).toEqual({ low: 0, basis: "unknown" });
  });

  it("says what the catalogue declares before the first poll, and no more", () => {
    const fresh = feedCost(whole, undefined, undefined, ROWS, ctx());
    expect(fresh.requestsPerDay).toEqual({ low: 1440, high: 1440, basis: "declared" });
    for (const name of ["downloadPerDay", "databaseWritesPerDay", "storedBytes"] as const) {
      expect(fresh[name]).toEqual({ low: 0, basis: "unknown" });
    }
    expect(fresh.recoverySec.basis).toBe("unknown");
    // How many pages a listing has is only known by asking.
    const paged = testFeed({
      endpoints: {
        main: {
          url: "https://example.test/feed",
          cadenceSec: 300,
          pagination: { mode: "page", param: "page", pageSize: 100 } as never,
        },
      },
    });
    expect(feedCost(paged, undefined, undefined, ROWS, ctx()).requestsPerDay).toEqual({
      low: 288,
      basis: "declared",
    });
  });

  it("falls with what is left out, by the rows that are no longer written", () => {
    const narrow = flowFeed(["speeds", "overlays"]);
    const cost = feedCost(narrow, whole, MEASURED, ROWS, ctx());
    // 100 of 700 rows a poll: every latest reading and the sites' own samples before.
    expect(cost.databaseWritesPerDay.expected).toBeCloseTo((8000 * 1440) / 7);
    // Nothing is known to be less at the most, and nothing less is downloaded.
    expect(cost.databaseWritesPerDay.high).toBe(14_000 * 1440);
    expect(cost.downloadPerDay).toMatchObject({ expected: 1.44e6 });
    expect(cost.storedBytes).toMatchObject({ high: 100 * 5000 + 100 * 2000 });
    // What was never written here stays unknown.
    const wider = feedCost(whole, narrow, MEASURED, ROWS, ctx());
    expect(wider.databaseWritesPerDay).toMatchObject({ basis: "unknown" });
    expect(wider.databaseWritesPerDay.high).toBeUndefined();
  });

  it("shows a national document behind a regional wish", () => {
    const area: [number, number, number, number] = [5, 52, 5.2, 52.2];
    const cost = (share?: number) =>
      feedCost(
        whole,
        whole,
        { ...MEASURED, ...(share === undefined ? {} : { insideArea: share }) },
        ROWS,
        ctx({ area }),
      ).acquires;
    expect(cost(0.04)).toMatchObject({ what: "source", area: "beyond", insideArea: 0.04 });
    expect(cost(1)).toMatchObject({ area: "unknown", insideArea: 1 });
    expect(cost(0)).toMatchObject({ area: "beyond", insideArea: 0 });
    const bounded = (bbox: typeof area) => {
      const feed = { ...whole, coverage: { ...whole.coverage, bbox } };
      return feedCost(feed, feed, { ...MEASURED, insideArea: 1 }, ROWS, ctx({ area })).acquires;
    };
    expect(bounded([4, 51, 6, 53])).toMatchObject({ area: "beyond", insideArea: 1 });
    expect(bounded([5.01, 52.01, 5.19, 52.19])).toMatchObject({ area: "inside", insideArea: 1 });
    expect(cost()).toMatchObject({ area: "unknown" });
    const cells = repoFeed("de-tankerkoenig-fuel");
    expect(feedCost(cells, undefined, undefined, ROWS, ctx({ area })).acquires.what).toBe("cell");
  });
});

describe("a whole selection", () => {
  it("detects unmeasured channel and history additions even to an approved unknown feed", () => {
    const narrow = flowFeed(["speeds"]);
    const selected = new Map([[whole.id, narrow]]);
    const costs = (feed: typeof whole) =>
      estimateCapacity(
        [feed],
        selected,
        measured({ feeds: new Map() }),
        ctx({ databaseBytes: 5e9 }),
      );
    const prior = costs(narrow);
    for (const output of ["channels", "history"]) {
      const after = costs(flowFeed(["speeds", output]));
      expect(uncertainCosts(after, prior, new Set([whole.id]))).toEqual([
        expect.stringContaining(whole.id),
      ]);
      expect(overCapacity(after, prior)).toHaveLength(1);
      expect(overCapacity(prior, after)).toEqual([]);
    }
  });

  it("rejects a peak over the limit with active work and maintenance, allowing a reduction", () => {
    const budgets = ctx({ databaseBytes: 7e9, reserveBytes: 500e6, maintenanceBytes: 300e6 });
    const numbers = measured({ reservedBytes: 1.2e9 });
    const after = estimateCapacity([whole], new Map(), numbers, budgets);
    const empty = estimateCapacity([], new Map(), numbers, budgets);
    expect(overCapacity(after, empty)).toHaveLength(1);
    expect(overCapacity(empty, after)).toEqual([]);
    expect(after.headroom.requiredBytes).toBeGreaterThan(7e9);
    expect(after.headroom.walBytes).toBeGreaterThan(0);
    expect(after.headroom.stageBytes).toBeGreaterThan(0);
    expect(
      overCapacity({ ...after, limits: { ...budgets.capacity, databaseBytes: 1e11 } }, empty),
    ).toEqual([]);
  });

  it("keeps the unknown in every sum", () => {
    expect(
      totalOf([
        { low: 1, high: 2, basis: "measured" },
        { low: 3, basis: "unknown" },
      ]),
    ).toEqual({ low: 4, parts: { measured: 1, unknown: 1 } });
  });

  it("is refused only where it grows past a limit for certain", () => {
    const estimate = (feed: typeof whole, limits: EstimateContext["capacity"]) =>
      estimateCapacity([feed], new Map([[whole.id, whole]]), measured(), ctx(limits));
    const limits = { databaseWritesPerDay: 5_000_000 };
    const now = estimate(whole, {});
    const nothing = estimateCapacity([], new Map(), measured(), ctx(limits));
    expect(overCapacity(estimate(whole, limits), nothing)).toMatchObject([
      { message: expect.stringContaining("database writes in a day: at least 10080000") },
    ]);
    // What is there already, or comes to less, is never refused.
    expect(overCapacity(estimate(whole, limits), now)).toEqual([]);
    expect(overCapacity(estimate(flowFeed(["speeds"]), limits), now)).toEqual([]);
    // The reserve is no room for another feed.
    const full = { databaseBytes: 5.2e9 };
    expect(overCapacity(estimate(whole, full), nothing)).toMatchObject([
      { message: expect.stringContaining("before its reserve") },
    ]);
  });

  it("is told in ranges with what they rest on", () => {
    const capacity = estimateCapacity(
      [whole, testFeed({ id: "lu-test-events" })],
      new Map([[whole.id, whole]]),
      measured(),
      ctx({ databaseBytes: 1e11, downloadPerDay: 1e9 }),
    );
    const text = capacityLines(capacity, { feeds: true }).join("\n");
    expect(text).toContain(
      "download a day   at least 1.3 MB (1 measured, 1 unknown); limit 1.0 GB",
    );
    expect(text).toContain("1,440 to 4,320, 2,160 on average (measured over 200 polls)");
    expect(text).toContain("downloads in a day cannot be told to stay within the limit");
    expect(text).toContain("small readers");
  });
});

it("uses the reviewed multipart and generation envelopes, intersecting tighter feed caps", () => {
  expect(trialLimits(repoFeed("de-dwd-cdc-weather"))).toEqual({
    requests: 3000,
    bytes: 16777216,
    deadlineSec: 1200,
  });
  expect(trialLimits(repoFeed("nz-geonet-quakes"))).toEqual({
    requests: 1800,
    bytes: 32000000,
    deadlineSec: 300,
  });
  const feed = repoFeed("it-agid-pun-charging");
  const acquisitionLimits = { requests: 10, bytes: 999999999, deadlineSec: 90 };
  expect(trialLimits({ ...feed, acquisitionLimits })).toEqual({
    requests: 10,
    bytes: 402653184,
    deadlineSec: 90,
  });
  expect(trialLimits(flowFeed())).toEqual({ requests: 512, bytes: 536870912, deadlineSec: 300 });
});

it("prices a six-hour reference separately from the five-minute poll and retains measured peaks across 304s", () => {
  const feed = repoFeed("fi-fintraffic-flow");
  const transfers = {
    commonBytes: 100,
    commonRequests: 2,
    byRole: {
      sites: { key: answerKeys(feed)["sites"]!, bytes: 900, requests: 1, cadenceSec: 21600 },
    },
  };
  const measure: FeedMeasured = {
    ...MEASURED,
    requests: { low: 1, mean: 1, high: 1 },
    receivedBytes: { low: 0, mean: 0, high: 0 },
    walBytes: { low: 20, mean: 20, high: 20 },
    qualification: {
      execution: executionDigest(feed),
      schedule: scheduleKey(feed),
      role: "primary",
      generation: 1,
      epoch: 0,
      state: "qualified",
      sample: {
        requestDigest: requestDigest(feed),
        coldBytes: 1000,
        growthBytes: 0,
        bytes: 1000,
        wal: 100,
        outputs: 1,
        cadenceSec: 300,
        durationMs: 2000,
        transfers,
      },
    },
  };
  const cost = feedCost(feed, feed, measure, ROWS, ctx({ deviceWriteFactor: 2 }));
  expect(cost.downloadPerDay).toMatchObject({ low: 0, high: 100 * 288 + 900 * 4 });
  expect(cost.requestsPerDay).toMatchObject({ low: 288, high: 2 * 288 + 4 });
  expect(cost.recoveryBytes.expected).toBe(1000);
  expect(cost.deviceWritesPerDay.high).toBe(2 * 100 * 288);
});

it("still prices the daily files of a feed whose last trial failed, and not those of another account", () => {
  const feed = repoFeed("fr-irve-charging");
  const key = answerKeys(feed);
  const part = (role: string, cadenceSec: number, bytes: number) => ({
    [role]: { key: key[role]!, cadenceSec, requests: 1, bytes },
  });
  const history: FeedMeasured = {
    polls: 0,
    records: 5,
    derived: 0,
    series: [],
    qualification: {
      execution: executionDigest(feed),
      schedule: scheduleKey(feed),
      role: "primary",
      generation: 1,
      epoch: 0,
      state: "failed",
      evidence: {
        requestDigest: requestDigest(feed),
        coldBytes: 111_000,
        transfers: {
          commonBytes: 0,
          commonRequests: 0,
          byRole: {
            ...part("main", 86_400, 100_000),
            ...part("status", 600, 1000),
            ...part("tariffs", 86_400, 10_000),
          },
        },
      },
    },
  };
  const cost = feedCost(feed, feed, history, ROWS, ctx());
  expect(cost.qualification).toBe("failed");
  expect(cost.downloadPerDay).toMatchObject({ high: 254_000, basis: "measured" });
  expect(cost.requestsPerDay).toMatchObject({ high: 146 });
  const other = readAs(feed, { publisher: 2 });
  expect(feedCost(other, feed, history, ROWS, ctx()).downloadPerDay.basis).not.toBe("measured");
});

it("uses ordinary role counters without promoting the source to a high-volume trial", () => {
  const src = repoFeed("fi-digitraffic-events");
  const ordinary = { ...MEASURED, role: "primary", cpuMs: 5, peakMemoryBytes: 2048 };
  const cost = feedCost(src, src, ordinary, ROWS, ctx());
  expect(cost.large).toBe(false);
  expect(cost.qualification).toBeUndefined();
  expect(cost.cpuMsPerDay.high).toBe(5 * 720);
  expect(cost.peakMemoryBytes.high).toBe(2048);
});

it("includes recent other work once, converts WAL once, and never blocks a reduction", () => {
  const values = measured({ other: { download: 5000, wal: 10000 } });
  const limits = ctx({
    downloadPerDay: 900 * 1440 + 1,
    databaseWritesPerDay: 7000 * 1440 + 1,
    deviceWriteFactor: 2,
  });
  const full = estimateCapacity([whole], new Map(), values, limits);
  expect(full.totals.downloadPerDay.low).toBe(900 * 1440 + 5000);
  expect(full.totals.databaseWritesPerDay.low).toBe(7000 * 1440 + 10000);
  expect(full.totals.deviceWritesPerDay.low).toBe(2 * (7000 * 1440 + 10000));
  const empty = estimateCapacity([], new Map(), values, limits);
  expect(overCapacity(full, empty)).toHaveLength(2);
  expect(overCapacity(empty, full)).toEqual([]);
});

it("keeps a missing transfer unknown and warns about the tightest account allowance", () => {
  const src = { ...whole, dailyByAccount: { first: 5000, second: 4000 } };
  const costs = estimateCapacity(
    [src],
    new Map([[src.id, src]]),
    measured({ feeds: new Map([[src.id, { ...MEASURED, unmeasured: true }]]) }),
    ctx({ downloadPerDay: 1e9 }),
  );
  expect(costs.feeds[0]?.downloadPerDay).toEqual({ low: 0, basis: "unknown" });
  expect(costs.totals.downloadPerDay.high).toBeUndefined();
  expect(costs.warnings).toContainEqual(
    expect.objectContaining({ code: "over_budget", feed: src.id }),
  );
});

it("cannot price a new account from the previous account's transfer window", () => {
  const feed = repoFeed("fr-irve-charging");
  const other = readAs(feed, { publisher: 2 });
  const price = feedCost(other, feed, MEASURED, ROWS, ctx());
  expect(price.downloadPerDay.basis).toBe("unknown");
  expect(price.requestsPerDay).toMatchObject({ basis: "declared", high: 146 });
});
