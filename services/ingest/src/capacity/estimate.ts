import { type Lane, type LeftOut, leftOut, plannedBy } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import type { Registry } from "@openconditions/model";
import {
  answerKeys,
  changedOnlyPacing,
  executionDigest,
  requestDigest,
  scheduleKey,
  scheduleOf,
} from "../acquisition/execution.js";
import { factsOf, slotOf } from "../domains.js";
import { type LaneLayout, laneOf } from "../importers/lanes.js";
import { confirmationSec, confirmingRoles } from "../pipeline/confirmation.js";
import { partCadence } from "../pipeline/roles.js";
import { dataRoles } from "../pipeline/run-types.js";
import { type Capacity, reserveOf } from "./limits.js";
import type { FeedMeasured, InstanceMeasured, RowBytes, SeriesCount, Spread } from "./measured.js";
import { recurringCosts } from "./recurring.js";
import {
  largeSource,
  MAX_FRONTIER_AGE_SEC,
  maintenanceOf,
  trialLimits,
  workingSet,
} from "./sizing.js";
import { QUALIFICATION_DAYS } from "./telemetry.js";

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
  qualification?: "required" | "running" | "failed" | "qualified";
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
   */
  code: "may_exceed" | "unknown" | "over_budget" | "beyond_area" | "no_limit";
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
export interface EstimateContext {
  registry: Registry;
  lanes: LaneLayout;
  capacity: Capacity;
  /** Days the hourly summaries are kept. */
  hourlyDays: number;
  approvals?: ReadonlyMap<string, { generation: number; epoch: number; delegated: boolean }>;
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

/** Whether readings of a property are kept as samples, for how many days, and summed up by the hour. */
function historyOf(registry: Registry, { property, component }: SeriesCount) {
  const retention = registry.property(property)?.retention;
  if (retention?.latestOnly || (component && retention?.componentHistory === false))
    return undefined;
  const hourly = retention?.rollup?.period === "hourly";
  return { days: retention?.rawDays, hourly };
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

export function storedBytes(
  feed: CatalogFeed,
  now: CatalogFeed | undefined,
  measured: Pick<FeedMeasured, "series" | "records"> | undefined,
  rows: RowBytes,
  { registry, hourlyDays }: Pick<EstimateContext, "registry" | "hourlyDays">,
): Amount {
  if (measured === undefined || measured.records + measured.series.length === 0) return UNKNOWN;
  const left = leftOut(factsOf(feed).outputs, feed.outputs);
  const kept = measured.series.filter((s) => isKept(s, left));
  const sizes = { record: measured.records, latest: 0, sample: 0, hour: 0 };
  let endless = false;
  for (const series of kept) {
    sizes.latest += series.series;
    const history = left?.history ? undefined : historyOf(registry, series);
    if (history === undefined) continue;
    if (history.days === undefined) endless = true;
    // Days leave together at UTC midnight plus one hour of drop slack.
    if (history.days !== undefined)
      sizes.sample +=
        series.series *
        Math.ceil((history.days * DAY_SEC + 25 * 3600) / scheduleOf(feed).cadenceSec);
    if (history.hourly) sizes.hour += series.series * 24 * hourlyDays;
  }
  const of = (kind: keyof RowBytes) =>
    (sizes[kind] === 0 ? 0 : (rows[kind] ?? Number.NaN)) * sizes[kind];
  const now_ = of("record") + of("latest");
  const filled = now_ + of("sample") + of("hour");
  if (Number.isNaN(now_)) return UNKNOWN;
  // At its least without any history, at its most once that reaches as far back as it is kept.
  return Number.isNaN(filled) || endless || adds(feed, now)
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
  // A rate edit moves the existing claim forward exactly one generation at commit.
  const paced = prior && now && changedOnlyPacing(now, feed) ? now : undefined;
  const trial =
    prior &&
    prior.execution === executionDigest(paced ?? feed) &&
    (!approval ||
      (approval.generation === prior.generation + (paced ? 1 : 0) &&
        approval.epoch === prior.epoch &&
        prior.role === (approval.delegated ? "heavy" : "primary")))
      ? prior
      : undefined;
  const sample = trial?.sample;
  // A new reader can use prior transfer sizes without inheriting qualification.
  // A changed request has no measured range until the new endpoint answers.
  const requests = requestDigest(feed);
  const last = prior?.sample ?? prior?.evidence;
  const known = last?.requestDigest === requests ? last.transfers : undefined;
  const changed =
    !known &&
    ((now && requestDigest(now) !== requests) ||
      (prior?.sample && prior.sample.requestDigest !== requests) ||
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
    downloadPerDay: measured?.unmeasured
      ? UNKNOWN
      : transfers(costs.downloads, declaredDownload(feed)),
    databaseWritesPerDay,
    deviceWritesPerDay,
    storedBytes: storedBytes(feed, now, measured, rows, ctx),
    ...(Object.keys(budget).length > 0 ? { budget } : {}),
    acquires: acquiresOf(feed, facts.footprint, measured, capacity.area),
    lane,
    large,
    expands: expandsSelection(feed, now),
    ...(polled && large ? { qualification: trial?.state ?? "required" } : {}),
    cpuMs: point(costs.cpuMs),
    cpuMsPerDay: point(costs.cpuMs === undefined ? undefined : costs.cpuMs * pollsPerDay(feed)),
    peakMemoryBytes: point(costs.peakMemoryBytes),
    // A grant is not evidence that a peer downloaded anything.
    peerEgressPerDay: UNKNOWN,
    bytesPerOutput: point(
      sample && sample.outputs > 0 ? sample.coldBytes / sample.outputs : undefined,
    ),
    recoveryBytes: sample ? { low: 0, expected: sample.coldBytes, basis: "measured" } : UNKNOWN,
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
  const growthBytes =
    sum("growthBytes") +
    costs.reduce(
      (n, { storedBytes, id, qualification }) =>
        n +
        Math.max(
          qualification === "qualified"
            ? (measured.feeds.get(id)?.qualification?.sample?.growthBytes ?? 0)
            : 0,
          storedBytes.high === undefined ? 0 : Math.ceil(storedBytes.high - storedBytes.low),
        ),
      0,
    );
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

// Slow feeds tick hourly. A tick exactly at expiry cannot reliably renew the measurement.
const LAST_RENEWAL_SEC = (QUALIFICATION_DAYS * 24 - 1) * 3600;

/**
 * Check increased load against declared limits and the affected schedules
 * against the lifetime of a high-volume qualification.
 */
export function overCapacity(
  after: CapacityPreview,
  before: CapacityPreview,
  concerned: readonly CatalogFeed[] = [],
): OverCapacity[] {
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
  const trials = new Set(after.feeds.filter((feed) => feed.qualification).map((feed) => feed.id));
  for (const feed of concerned) {
    if (!trials.has(feed.id) || confirmationSec(feed) <= LAST_RENEWAL_SEC) continue;
    const endpoints =
      feed.rawRetention === "none"
        ? dataRoles(feed).join(", ")
        : confirmingRoles(feed).join(" or ");
    found.push({
      feed: feed.id,
      message: `${feed.id} has no scheduled poll that can renew its storage qualification before it expires after ${QUALIFICATION_DAYS} days`,
      remedy: `keep the interval of ${endpoints} at ${LAST_RENEWAL_SEC} seconds or less within the publisher's limits, or pause the feed`,
    });
  }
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
  return [...tight, ...overBudget, ...beyond, ...undeclared];
}
