import { type Lane, type LeftOut, leftOut, plannedBy } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import type { Registry } from "@openconditions/model";
import {
  answerKeys,
  readingDigest,
  requestDigest,
  scheduleKey,
  scheduleOf,
} from "../acquisition/execution.js";
import { factsOf, slotOf } from "../domains.js";
import { type LaneLayout, laneOf } from "../importers/lanes.js";
import { partCadence } from "../pipeline/roles.js";
import { bytes } from "./amounts.js";
import {
  type History,
  type HistoryKept,
  historyBytes,
  historyOf,
  historyRows,
  historyToCome,
} from "./history.js";
import { type Capacity, reserveOf } from "./limits.js";
import type { FeedMeasured, InstanceMeasured, RowBytes, SeriesCount, Spread } from "./measured.js";
import { type OverLimit, trialOver } from "./over-limit.js";
import { recurringCosts } from "./recurring.js";
import {
  coldBytes,
  largeSource,
  limitFor,
  MAX_FRONTIER_AGE_SEC,
  maintenanceOf,
  trialLimits,
  workingSet,
} from "./sizing.js";
import { isMeasured, type QualificationState } from "./trials.js";

/**
 * What a selection takes to run, as far as it can be told without asking
 * anyone: from what the catalogue and the slots declare, and from what this
 * instance measured of its own work. What neither says is unknown, and stays
 * so in every sum it is part of.
 */

/** What a figure rests on. */
type Basis = "declared" | "measured" | "unknown";

/** A range. Without `high` it is at least `low`, and nobody can say how much more. */
export interface Amount {
  low: number;
  /** What it comes to on average, where that was measured. */
  expected?: number;
  high?: number;
  basis: Basis;
}

/** The sum of several ranges, with how many of them each basis has. */
export interface Total {
  low: number;
  /** Absent as soon as one part has no upper end. */
  high?: number;
  parts: Partial<Record<Basis, number>>;
}

const DIMENSIONS = [
  "requestsPerDay",
  "downloadPerDay",
  "databaseWritesPerDay",
  "deviceWritesPerDay",
  "storedBytes",
  "cpuMsPerDay",
  "peakMemoryBytes",
  "peerEgressPerDay",
] as const;
type Dimension = (typeof DIMENSIONS)[number];

export interface FeedCost extends Record<Dimension, Amount> {
  id: string;
  /** How far the trial is that measures a high-volume feed; absent for any other. */
  qualification?: QualificationState;
  /** The trials in a row that ended without a measurement, and when the next may begin. */
  retry?: { failures: number; after?: string };
  /** What its measurement does not fit, while that keeps it from polling. */
  overLimit?: OverLimit;
  cpuMs: Amount;
  bytesPerOutput: Amount;
  recoveryBytes: Amount;
  expands: boolean;
  /** The polls of this instance it was measured by. */
  polls: number;
  /** What its publisher allows, as the catalogue has it. */
  budget?: { perMinute?: number; perDay?: number };
  /**
   * What one acquisition fetches however little of it is wanted: everything the
   * source has, or a cell. `area` says whether that is more than the instance is
   * for, and `insideArea` how much of what was stored lies within it.
   */
  acquires: {
    what: "source" | "cell";
    coverage: string[];
    area?: "inside" | "beyond" | "unknown";
    insideArea?: number;
  };
  /** Where its answers are decoded. */
  lane: Lane;
  /** Its answers are large, or each poll writes the readings of a whole network. */
  large: boolean;
  /** How old its data may be before the next poll brings newer. */
  ageSec: Amount;
  /** From a start with nothing until its current data is there; its history fills at the pace it is made. */
  recoverySec: Amount;
  /** Days until its history reaches as far back as it is kept. */
  historyDays?: number;
}

/** The most memory the readers of a lane may take at once, as this process is set up. */
interface LaneMemory {
  lane: Lane;
  feeds: number;
  bytes: number;
}

export interface CapacityPreview {
  feeds: FeedCost[];
  totals: Record<Dimension, Total>;
  memory: LaneMemory[];
  /** The database as it is, before the change. */
  databaseBytes: number;
  headroom: {
    reservedBytes: number;
    stageBytes: number;
    walBytes: number;
    growthBytes: number;
    maintenanceBytes: number;
    requiredBytes: number;
    rollupLagSec?: number;
  };
  limits: Capacity;
  /** What may not fit, or cannot be told to fit: it holds nothing up by itself. */
  warnings: CapacityWarning[];
  /**
   * What a change adds without anybody being able to say that there is room for
   * it: it goes through only where its operator accepts that.
   */
  uncertain: string[];
}

/** A limit a selection is measured against. */
type MeasuredLimit =
  | "downloadPerDay"
  | "databaseWritesPerDay"
  | "deviceWritesPerDay"
  | "databaseBytes"
  | "cpuMsPerDay"
  | "peakMemoryBytes"
  | "peerEgressPerDay";

interface CapacityWarning {
  /**
   * `may_exceed`: the most it can come to is past `limit`. `unknown`: part of it
   * is, so nobody can say. `over_budget`: `feed` may ask more than its publisher
   * allows. `beyond_area`: `feed` is fetched whole, however small the area.
   * `no_limit`: `limit` is not declared, and nothing stops the instance before it has to.
   * `stopped`: `feed` was measured, does not fit `limit` and polls no more until it does.
   */
  code: "may_exceed" | "unknown" | "over_budget" | "beyond_area" | "no_limit" | "stopped";
  limit?: MeasuredLimit;
  feed?: string;
  message: string;
}

const DAY_SEC = 86_400;
const UNKNOWN: Amount = { low: 0, basis: "unknown" };

const times = ({ low, mean, high }: Spread, factor: number): Amount => ({
  low: low * factor,
  expected: mean * factor,
  high: high * factor,
  basis: "measured",
});

/** How a feed is asked and kept: the facts the estimate rests on. */
export interface EstimateContext extends HistoryKept {
  lanes: LaneLayout;
  capacity: Capacity;
  approvals?: ReadonlyMap<string, { delegated: boolean }>;
}

const pollsPerDay = (feed: CatalogFeed) => DAY_SEC / scheduleOf(feed).cadenceSec;

/** The requests a day the definition itself says: at least one for each address at its interval. */
function declaredRequests(feed: CatalogFeed): Amount {
  if (feed.accessMode === "on_demand") {
    const { perDay, perMinute } = feed.requestLimits ?? {};
    const high = perDay ?? (perMinute === undefined ? undefined : perMinute * 1440);
    return high === undefined ? UNKNOWN : { low: 0, high, basis: "declared" };
  }
  const endpoints = Object.values(feed.endpoints);
  const low = endpoints.reduce(
    (sum, { urls, cadenceSec }) => sum + (Math.max(1, urls?.length ?? 1) * DAY_SEC) / cadenceSec,
    0,
  );
  const planned = plannedBy(slotOf(feed), feed);
  const perPoll = planned || feed.acquisitionLimits ? trialLimits(feed).requests : undefined;
  if (perPoll !== undefined) return { low, high: perPoll * pollsPerDay(feed), basis: "declared" };
  // Pages, items, links and values of a field are only counted by asking.
  const open =
    endpoints.some((e) => e.pagination || e.each || e.follow || e.expand || e.reference) ||
    factsOf(feed).delivery === "generation";
  return open ? { low, basis: "declared" } : { low, high: low, basis: "declared" };
}

function declaredDownload(feed: CatalogFeed): Amount {
  const perPoll =
    plannedBy(slotOf(feed), feed) || feed.acquisitionLimits ? trialLimits(feed).bytes : undefined;
  return perPoll === undefined
    ? UNKNOWN
    : { low: 0, high: perPoll * pollsPerDay(feed), basis: "declared" };
}

const isKept = (series: SeriesCount, left: LeftOut | undefined) =>
  left === undefined ||
  (!left.properties.has(series.property) && !(left.components && series.component));

/** The rows one poll writes of the series `left` leaves: their latest row, and a sample where one is kept. */
const rowsPerPoll = (registry: Registry, series: readonly SeriesCount[], left?: LeftOut) =>
  series
    .filter((s) => isKept(s, left))
    .reduce((n, s) => n + s.series * (left?.history || !historyOf(registry, s) ? 1 : 2), 0);

/** The outputs `feed` has and `now`, the feed as it is stored from, has not. */
const adds = (feed: CatalogFeed, now: CatalogFeed | undefined) => {
  const offered = Object.keys(factsOf(feed).outputs);
  const had = now?.outputs ?? (now ? Object.keys(factsOf(now).outputs) : offered);
  return (feed.outputs ?? offered).some((name) => !had.includes(name));
};

export const expandsSelection = (feed: CatalogFeed, prior: CatalogFeed | undefined) =>
  prior !== undefined &&
  (adds(feed, prior) || (prior.keepsRawFiles === false && feed.keepsRawFiles !== false));

function writesPerDay(
  feed: CatalogFeed,
  now: CatalogFeed | undefined,
  measured: FeedMeasured | undefined,
  { registry }: EstimateContext,
): Amount {
  const wal = measured?.walBytes;
  if (wal === undefined || measured === undefined) return UNKNOWN;
  const facts = factsOf(feed);
  const all = rowsPerPoll(registry, measured.series, now && leftOut(facts.outputs, now.outputs));
  const kept = rowsPerPoll(registry, measured.series, leftOut(facts.outputs, feed.outputs));
  const share = all === 0 ? 1 : Math.min(1, kept / all);
  const whole = times(wal, pollsPerDay(feed));
  // What it adds was never written here: there is no telling how much that is.
  if (adds(feed, now)) return { low: whole.low * share, basis: "unknown" };
  return {
    low: whole.low * share,
    expected: (whole.expected ?? 0) * share,
    // Records beside the readings are not narrowed by it, so the most stays the most.
    high: whole.high as number,
    basis: "measured",
  };
}

/** The series of a feed as it is to be read. */
const seriesOf = (feed: CatalogFeed, { series }: Pick<FeedMeasured, "series">) => {
  const left = leftOut(factsOf(feed).outputs, feed.outputs);
  return series.filter((s) => isKept(s, left));
};

/** The rows its history comes to; undefined where that has no end. */
const historyIn = (
  feed: CatalogFeed,
  measured: Pick<FeedMeasured, "series">,
  kept: HistoryKept,
): History | undefined =>
  leftOut(factsOf(feed).outputs, feed.outputs)?.history
    ? { sample: 0, hour: 0 }
    : historyRows(seriesOf(feed, measured), scheduleOf(feed).cadenceSec, kept);

function storedBytes(
  feed: CatalogFeed,
  now: CatalogFeed | undefined,
  measured: FeedMeasured | undefined,
  rows: RowBytes,
  kept: HistoryKept,
): Amount {
  if (measured === undefined || measured.records + measured.series.length === 0) return UNKNOWN;
  const latest = seriesOf(feed, measured).reduce((sum, { series }) => sum + series, 0);
  const history = historyIn(feed, measured, kept);
  const of = (kind: keyof RowBytes, n: number) => (n === 0 ? 0 : (rows[kind] ?? Number.NaN)) * n;
  const now_ = of("record", measured.records) + of("latest", latest);
  const filled = history && now_ + of("sample", history.sample) + of("hour", history.hour);
  if (Number.isNaN(now_)) return UNKNOWN;
  // At its least without any history, at its most once that reaches as far back as it is kept.
  return filled === undefined || Number.isNaN(filled) || adds(feed, now)
    ? { low: now_, basis: "unknown" }
    : { low: now_, high: filled, basis: "measured" };
}

function acquiresOf(
  { coverage, country }: CatalogFeed,
  what: "source" | "cell",
  measured: FeedMeasured | undefined,
  area: Capacity["area"],
): FeedCost["acquires"] {
  const places = coverage.countries ?? (country ? [country] : []);
  if (what === "cell" || area === undefined) return { what, coverage: [...places] };
  const inside = measured?.insideArea;
  const { bbox } = coverage;
  const within =
    bbox !== undefined &&
    bbox[0] >= area[0] &&
    bbox[1] >= area[1] &&
    bbox[2] <= area[2] &&
    bbox[3] <= area[3];
  // An observed record can disprove a boundary. Even a full day of local
  // records cannot establish a boundary for the next document.
  const standing =
    inside !== undefined && inside < 1 ? "beyond" : within ? "inside" : bbox ? "beyond" : "unknown";
  return {
    what,
    coverage: [...places],
    area: standing,
    ...(inside === undefined ? {} : { insideArea: inside }),
  };
}

const point = (n: number | undefined): Amount =>
  n === undefined ? UNKNOWN : { low: n, high: n, basis: "measured" };

/**
 * The cost of one feed as it is to be read. `now` is the feed as it is read
 * here today, which what was measured of it belongs to.
 */
export function feedCost(
  feed: CatalogFeed,
  now: CatalogFeed | undefined,
  measured: FeedMeasured | undefined,
  rows: RowBytes,
  ctx: EstimateContext,
): FeedCost {
  const { capacity, lanes, hourlyDays } = ctx;
  const facts = factsOf(feed);
  const schedule = scheduleOf(feed);
  const { offers, records } = partCadence(feed);
  const oldestSec = Math.max(offers, records);
  const polled = feed.accessMode !== "on_demand";
  const lane = laneOf(slotOf(feed).lane ?? "small", measured?.receivedBytes?.high ?? 0, lanes);
  const large =
    lane !== "small" ||
    largeSource(feed, measured?.receivedBytes?.high) ||
    !!measured?.qualification;
  const prior = measured?.qualification;
  const approval = ctx.approvals?.get(feed.id);
  const trial =
    prior &&
    prior.reading === readingDigest(feed) &&
    (!approval || prior.role === (approval.delegated ? "heavy" : "primary"))
      ? prior
      : undefined;
  const sample = trial && isMeasured(trial) ? trial.sample : undefined;
  // A new reader can go by what the same requests transferred before, but was not measured itself.
  // A changed request has no measured range until the new endpoint answers.
  const requests = requestDigest(feed);
  const known = prior?.sample?.requestDigest === requests ? prior.sample.transfers : undefined;
  const changed =
    !known &&
    ((now && requestDigest(now) !== requests) ||
      Object.entries(measured?.byRole ?? {}).some(
        ([role, part]) => answerKeys(feed)[role] !== part.key,
      ));
  const costs = recurringCosts(schedule.cadenceSec, measured, sample, scheduleKey(feed), known);
  const transfers = (
    range: ReturnType<typeof recurringCosts>["downloads"],
    declared: Amount,
  ): Amount => (polled && !changed && range ? { ...range, basis: "measured" } : declared);
  const databaseWritesPerDay = { ...(polled ? writesPerDay(feed, now, measured, ctx) : UNKNOWN) };
  if (polled && costs.wal !== undefined && !adds(feed, now)) {
    databaseWritesPerDay.high = costs.wal * pollsPerDay(feed);
    databaseWritesPerDay.basis = "measured";
  }
  const factor = capacity.deviceWriteFactor;
  const scaled = (n: number | undefined) => (n === undefined ? undefined : n * (factor ?? 0));
  const deviceWritesPerDay: Amount =
    factor === undefined || databaseWritesPerDay.basis === "unknown"
      ? UNKNOWN
      : (Object.fromEntries(
          Object.entries({
            low: scaled(databaseWritesPerDay.low),
            expected: scaled(databaseWritesPerDay.expected),
            high: scaled(databaseWritesPerDay.high),
            basis: "declared",
          }).filter(([, value]) => value !== undefined),
        ) as unknown as Amount);

  const took = measured?.durationMs;
  const seconds = (ms: number) => Math.ceil(ms / 1000);
  const { perMinute, perDay: stated } = feed.requestLimits ?? {};
  const daily = Object.values(feed.dailyByAccount ?? {}).reduce<number | undefined>(
    (least, limit) => Math.min(least ?? limit, limit),
    stated,
  );
  const budget = {
    ...(perMinute === undefined ? {} : { perMinute }),
    ...(daily === undefined ? {} : { perDay: daily }),
  };
  const keepsHistory =
    facts.outputs["history"] !== undefined && (feed.outputs?.includes("history") ?? true);
  return {
    id: feed.id,
    polls: measured?.polls ?? 0,
    requestsPerDay: transfers(costs.requests, declaredRequests(feed)),
    downloadPerDay: transfers(costs.downloads, declaredDownload(feed)),
    databaseWritesPerDay,
    deviceWritesPerDay,
    storedBytes: storedBytes(feed, now, measured, rows, ctx),
    ...(Object.keys(budget).length > 0 ? { budget } : {}),
    acquires: acquiresOf(feed, facts.footprint, measured, capacity.area),
    lane,
    large,
    expands: expandsSelection(feed, now),
    ...(polled && large ? { qualification: trial?.state ?? "required" } : {}),
    ...(trial && trial.failures > 0
      ? {
          retry: {
            failures: trial.failures,
            ...(trial.retryAt ? { after: trial.retryAt.toISOString() } : {}),
          },
        }
      : {}),
    ...(trial?.overLimit ? { overLimit: trial.overLimit } : {}),
    cpuMs: point(costs.cpuMs),
    cpuMsPerDay: point(costs.cpuMs === undefined ? undefined : costs.cpuMs * pollsPerDay(feed)),
    peakMemoryBytes: point(costs.peakMemoryBytes),
    // A grant is not evidence that a peer downloaded anything.
    peerEgressPerDay: UNKNOWN,
    bytesPerOutput: point(
      sample && sample.outputs > 0 ? coldBytes(sample) / sample.outputs : undefined,
    ),
    recoveryBytes: sample ? { low: 0, expected: coldBytes(sample), basis: "measured" } : UNKNOWN,
    ageSec: took
      ? {
          low: 0,
          high: oldestSec + seconds(took.high),
          basis: "measured",
        }
      : polled
        ? { low: 0, high: oldestSec, basis: "declared" }
        : { low: 0, high: feed.onDemand?.ttlSec ?? schedule.cadenceSec, basis: "declared" },
    // A poll is only part of recovery. Restoring a base can also wait for a quota reset.
    recoverySec: sample
      ? { low: 0, expected: seconds(sample.durationMs), basis: "measured" }
      : UNKNOWN,
    ...(keepsHistory ? { historyDays: hourlyDays } : {}),
  };
}

export function totalOf(amounts: readonly Amount[]): Total {
  const parts: Total["parts"] = {};
  for (const { basis } of amounts) parts[basis] = (parts[basis] ?? 0) + 1;
  const low = amounts.reduce((sum, amount) => sum + amount.low, 0);
  return amounts.some(({ high }) => high === undefined)
    ? { low, parts }
    : { low, high: amounts.reduce((sum, { high = 0 }) => sum + high, 0), parts };
}

const totalsOf = (feeds: readonly FeedCost[], measured: InstanceMeasured, factor?: number) => {
  const totals = Object.fromEntries(
    DIMENSIONS.map((name) => [name, totalOf(feeds.map((feed) => feed[name]))]),
  ) as Record<Dimension, Total>;
  if (measured.other) {
    const allow = (total: Total, bytes: number) => {
      total.low += bytes;
      if (total.high !== undefined) total.high += bytes;
    };
    allow(totals.downloadPerDay, measured.other.download);
    allow(totals.databaseWritesPerDay, measured.other.wal);
    if (factor !== undefined) allow(totals.deviceWritesPerDay, measured.other.wal * factor);
  }
  // A cgroup peak includes all overlapping readers of its role. Count it once.
  const peaks = new Map<string, Amount>();
  for (const feed of feeds) {
    const history = measured.feeds.get(feed.id);
    const role = history?.qualification?.role ?? history?.role;
    const key = role && feed.peakMemoryBytes.high !== undefined ? role : `unknown:${feed.id}`;
    if ((peaks.get(key)?.low ?? -1) < feed.peakMemoryBytes.low)
      peaks.set(key, feed.peakMemoryBytes);
  }
  totals.peakMemoryBytes = totalOf([...peaks.values()]);
  // A page can mix sources or be anonymous. Count delivered bytes once,
  // even without any grants, and make no prediction about future requests.
  totals.peerEgressPerDay = totalOf([
    measured.peerBytesToday === undefined
      ? UNKNOWN
      : { low: measured.peerBytesToday, basis: "measured" },
  ]);
  return totals;
};

/** The memory the lanes in use may take: bounded by their children, never by the number of feeds. */
function memoryOf(feeds: readonly FeedCost[], lanes: LaneLayout): LaneMemory[] {
  return (["small", "large", "stream"] as const).flatMap((lane) => {
    // Lanes that share their children are one: what either needs is counted once.
    if (lane === "stream" && lanes.stream === lanes.large) return [];
    const shared = lane === "large" && lanes.stream === lanes.large;
    const n = feeds.filter(
      (feed) => feed.lane === lane || (shared && feed.lane === "stream"),
    ).length;
    const { children, heapMb } = lanes[lane];
    return n === 0 ? [] : [{ lane, feeds: n, bytes: Math.min(n, children) * heapMb * 1024 * 1024 }];
  });
}

/** What a whole selection takes to run, and what of it may not fit. */
export function estimateCapacity(
  feeds: readonly CatalogFeed[],
  now: ReadonlyMap<string, CatalogFeed>,
  measured: InstanceMeasured,
  ctx: EstimateContext,
): CapacityPreview {
  const costs = feeds
    .map((feed) =>
      feedCost(feed, now.get(feed.id), measured.feeds.get(feed.id), measured.rows, ctx),
    )
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const byId = new Map(feeds.map((feed) => [feed.id, feed]));
  const peaks = costs.map((cost) => {
    const feed = byId.get(cost.id);
    if (!feed) throw new Error(`no definition for ${cost.id}`);
    const history = measured.feeds.get(cost.id);
    const input =
      cost.qualification && cost.qualification !== "qualified"
        ? trialLimits(feed).bytes
        : (history?.receivedBytes?.high ?? (cost.large ? trialLimits(feed).bytes : 64 * 1024));
    const sample = cost.qualification === "qualified" ? history?.qualification?.sample : undefined;
    return workingSet(
      Math.max(input, sample?.bytes ?? 0),
      Math.max(history?.walBytes?.high ?? 0, sample?.wal ?? 0),
    );
  });
  const sum = (field: "stageBytes" | "walBytes" | "growthBytes") =>
    peaks.reduce((n, peak) => n + peak[field], 0);
  // A poll may wait on a decoder with its download staged. Count every concurrent input.
  const stageBytes = sum("stageBytes");
  const walBytes = sum("walBytes");
  // One that stands still at a limit adds nothing, as in a trial of another feed.
  const histories = costs.flatMap(({ id, overLimit }) => {
    const [feed, stored] = [byId.get(id), measured.feeds.get(id)];
    const rows = feed && stored && !overLimit ? historyIn(feed, stored, ctx) : undefined;
    return rows ? [historyBytes(rows, measured.rows)] : [];
  });
  const growthBytes = sum("growthBytes") + historyToCome(histories, measured.history);
  const maintenanceBytes = maintenanceOf(ctx.capacity);
  const reservedBytes = measured.reservedBytes ?? 0;
  const requiredBytes =
    measured.databaseBytes +
    reservedBytes +
    stageBytes +
    walBytes +
    growthBytes +
    maintenanceBytes +
    reserveOf(ctx.capacity);
  const preview: CapacityPreview = {
    headroom: {
      reservedBytes,
      stageBytes,
      walBytes,
      growthBytes,
      maintenanceBytes,
      requiredBytes,
      ...(measured.rollupLagSec === undefined ? {} : { rollupLagSec: measured.rollupLagSec }),
    },
    feeds: costs,
    totals: totalsOf(costs, measured, ctx.capacity.deviceWriteFactor),
    memory: memoryOf(costs, ctx.lanes),
    databaseBytes: measured.databaseBytes,
    limits: ctx.capacity,
    warnings: [],
    uncertain: [],
  };
  return { ...preview, warnings: warningsOf(preview) };
}

/** Each declared limit with what the selection comes to against it. */
function measuresOf({ totals, limits, databaseBytes }: CapacityPreview) {
  const { databaseBytes: size, databaseWritesPerDay, deviceWritesPerDay, downloadPerDay } = limits;
  const all: {
    name: MeasuredLimit;
    what: string;
    limit: number | undefined;
    total: Total;
    remedy: string;
  }[] = [
    {
      name: "cpuMsPerDay",
      what: "ingest CPU milliseconds in a day",
      limit: limits.cpuMsPerDay,
      total: totals.cpuMsPerDay,
      remedy: "lengthen the intervals or select fewer feeds",
    },
    {
      name: "peakMemoryBytes",
      what: "peak ingest memory",
      limit: limits.peakMemoryBytes,
      total: totals.peakMemoryBytes,
      remedy: "reduce overlapping work or raise the memory limit",
    },
    {
      name: "peerEgressPerDay",
      what: "peer egress in a day",
      limit: limits.peerEgressPerDay,
      total: totals.peerEgressPerDay,
      remedy: "reduce peer grants or raise the egress limit",
    },
    {
      name: "downloadPerDay",
      what: "downloads in a day",
      limit: downloadPerDay,
      total: totals.downloadPerDay,
      remedy: "select fewer feeds, lengthen intervals, or raise the limit",
    },
    {
      name: "databaseWritesPerDay",
      what: "database writes in a day",
      limit: databaseWritesPerDay,
      total: totals.databaseWritesPerDay,
      remedy: "keep fewer outputs, lengthen intervals, or raise the limit",
    },
    {
      name: "deviceWritesPerDay",
      what: "device writes in a day",
      limit: deviceWritesPerDay,
      total: totals.deviceWritesPerDay,
      remedy: "keep fewer outputs, lengthen intervals, or raise the limit",
    },
    {
      name: "databaseBytes",
      what: "database size",
      limit: size === undefined ? undefined : size - reserveOf(limits),
      total: totals.storedBytes,
      remedy: "keep less history or fewer outputs, or give the database more room",
    },
  ];
  return all.flatMap(({ limit, ...measure }) =>
    limit === undefined ? [] : [{ ...measure, limit, databaseBytes }],
  );
}

export interface OverCapacity {
  feed?: string;
  message: string;
  remedy: string;
}

/** Checks increased load against the declared limits. */
export function overCapacity(after: CapacityPreview, before: CapacityPreview): OverCapacity[] {
  const prior = new Map(
    measuresOf({ ...before, limits: after.limits }).map(({ what, total }) => [what, total]),
  );
  const known = new Set(before.feeds.map(({ id }) => id));
  const grows =
    after.feeds.some(({ id, expands }) => !known.has(id) || expands) ||
    after.totals.requestsPerDay.low > before.totals.requestsPerDay.low;
  const found: OverCapacity[] = measuresOf(after).flatMap(
    ({ name, what, limit, total, remedy }) => {
      const was = prior.get(what)?.low ?? 0;
      return total.low > limit && total.low > was
        ? [
            {
              message: `${what}: at least ${total.low} of ${limit} ${name === "cpuMsPerDay" ? "ms" : "bytes"}`,
              remedy,
            },
          ]
        : [];
    },
  );
  const { databaseBytes: size } = after.limits;
  const room = size === undefined ? undefined : size - reserveOf(after.limits);
  if (
    grows &&
    (after.headroom.rollupLagSec ?? 0) > MAX_FRONTIER_AGE_SEC &&
    after.feeds.some((f) => f.large && (!known.has(f.id) || f.expands))
  ) {
    found.push({
      message: "hourly rollups are more than a day behind",
      remedy: "restore rollup progress before increasing the workload",
    });
  }
  if (size !== undefined && room !== undefined && after.headroom.requiredBytes > size && grows) {
    found.push({
      message: `the database and overlapping work need ${after.headroom.requiredBytes - reserveOf(after.limits)} of the ${room} bytes available before its reserve`,
      remedy: "free or declare more room before adding a feed",
    });
  }
  return found;
}

/** So many new feeds at once weigh as much as a large one, though each may be small. */
const MANY_FEEDS = 10;

/** Whether nobody can say what a polled feed writes or keeps. What a cell costs, its reader asks for. */
const isUntold = ({ acquires, databaseWritesPerDay, storedBytes }: FeedCost): boolean =>
  acquires.what === "source" &&
  (databaseWritesPerDay.high === undefined || storedBytes.high === undefined);

/**
 * What a change adds that may not fit, or that nobody can tell to: a feed of much
 * data that was never stored here, or so much more of it as its new
 * outputs bring; many feeds at once, each unknown; and whatever may take the whole
 * past a declared limit. What stays as it was, or becomes less, is none of it, nor is
 * one of `approved` that only stood still: that was decided when it was approved.
 */
export function uncertainCosts(
  after: CapacityPreview,
  before: CapacityPreview,
  approved: ReadonlySet<string>,
): string[] {
  const prior = new Map(before.feeds.map((feed) => [feed.id, feed]));
  const added = after.feeds.filter((feed) => {
    const was = prior.get(feed.id);
    return (
      isUntold(feed) &&
      (feed.expands || (was === undefined ? !approved.has(feed.id) : !isUntold(was)))
    );
  });
  const large = added.filter((feed) => feed.large || feed.expands).map(({ id }) => id);
  const limits = new Map(
    measuresOf({ ...before, limits: after.limits }).map(({ what, total }) => [what, total]),
  );
  const over = measuresOf(after).flatMap(({ name, what, limit, total: { low, high } }) => {
    const was = limits.get(what)?.high;
    return high !== undefined && high > limit && low <= limit && (was === undefined || high > was)
      ? [`${what} may come to ${high} of ${limit} ${name === "cpuMsPerDay" ? "ms" : "bytes"}`]
      : [];
  });
  return [
    ...(large.length > 0
      ? [
          `nobody can tell yet what ${large.join(", ")} will write and keep here, and it is a lot of data`,
        ]
      : []),
    ...(large.length === 0 && added.length >= MANY_FEEDS
      ? [`nobody can tell yet what ${added.length} new feeds will write and keep here`]
      : []),
    ...over,
  ];
}

function warningsOf(preview: CapacityPreview): CapacityWarning[] {
  const tight = measuresOf(preview).flatMap(({ name, what, limit, total }): CapacityWarning[] => {
    if (total.high === undefined) {
      const message = `${what} cannot be told to stay within the limit: part of it is unknown`;
      return [{ code: "unknown", limit: name, message }];
    }
    return total.high > limit && total.low <= limit
      ? [{ code: "may_exceed", limit: name, message: `${what} may go past the limit` }]
      : [];
  });
  const overBudget = preview.feeds.flatMap(
    ({ id, requestsPerDay: { low, high = low }, budget }): CapacityWarning[] =>
      budget?.perDay !== undefined && high > budget.perDay
        ? [
            {
              code: "over_budget",
              feed: id,
              message: `${id} may need ${Math.ceil(high)} requests a day, and its publisher allows ${budget.perDay}`,
            },
          ]
        : [],
  );
  const { databaseBytes: size } = preview.limits;
  const { requiredBytes, maintenanceBytes } = preview.headroom;
  const needs = limitFor(
    requiredBytes - maintenanceBytes - reserveOf(preview.limits),
    preview.limits,
  );
  const outgrown: CapacityWarning[] =
    size !== undefined && needs > size
      ? [
          {
            code: "may_exceed",
            limit: "databaseBytes",
            message:
              `the database needs a limit of ${bytes(needs)} for its history that is still to come and for the work of these feeds, ` +
              `and has ${bytes(size)}. Polls wait once the room is used up`,
          },
        ]
      : [];
  const beyond = preview.feeds.flatMap(({ id, acquires }): CapacityWarning[] =>
    acquires.area === "beyond"
      ? [
          {
            code: "beyond_area",
            feed: id,
            message:
              `${id} is fetched whole (${acquires.coverage.join(", ") || "its whole coverage"}), however small the area is` +
              (acquires.insideArea === undefined
                ? ""
                : `: ${Math.round(acquires.insideArea * 100)}% of current records lie entirely inside it`),
          },
        ]
      : [],
  );
  const undeclared: CapacityWarning[] =
    preview.limits.databaseBytes === undefined
      ? [
          {
            code: "no_limit",
            limit: "databaseBytes",
            message:
              "declare a database size before a high-volume trial. Other polls have no database size protection",
          },
        ]
      : [];
  const stopped = preview.feeds.flatMap(({ id, overLimit }): CapacityWarning[] =>
    overLimit
      ? [
          {
            code: "stopped",
            feed: id,
            limit: overLimit.limit,
            message: `${id} stands still: ${trialOver(overLimit)}`,
          },
        ]
      : [],
  );
  return [...stopped, ...outgrown, ...tight, ...overBudget, ...beyond, ...undeclared];
}
