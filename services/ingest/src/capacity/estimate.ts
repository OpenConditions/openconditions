import { type Lane, type LeftOut, leftOut, plannedBy } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import type { Registry } from "@openconditions/model";
import { scheduleOf } from "../acquisition/execution.js";
import { factsOf, slotOf } from "../domains.js";
import { LARGE_BYTES, type LaneLayout, laneOf } from "../importers/lanes.js";
import { type Capacity, reserveOf } from "./limits.js";
import type { FeedMeasured, InstanceMeasured, RowBytes, SeriesCount, Spread } from "./measured.js";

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
] as const;
type Dimension = (typeof DIMENSIONS)[number];

export interface FeedCost extends Record<Dimension, Amount> {
  id: string;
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
  "downloadPerDay" | "databaseWritesPerDay" | "deviceWritesPerDay" | "databaseBytes";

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
  const perPoll = planned?.requests ?? feed.acquisitionLimits?.requests;
  if (perPoll !== undefined) return { low, high: perPoll * pollsPerDay(feed), basis: "declared" };
  // Pages, items, links and values of a field are only counted by asking.
  const open =
    endpoints.some((e) => e.pagination || e.each || e.follow || e.expand || e.reference) ||
    factsOf(feed).delivery === "generation";
  return open ? { low, basis: "declared" } : { low, high: low, basis: "declared" };
}

function declaredDownload(feed: CatalogFeed): Amount {
  const perPoll =
    plannedBy(slotOf(feed), feed)?.totalBytes ?? feed.acquisitionLimits?.bytes ?? undefined;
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
  const had = now?.outputs ?? offered;
  return (feed.outputs ?? offered).some((name) => !had.includes(name));
};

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

function storedBytes(
  feed: CatalogFeed,
  now: CatalogFeed | undefined,
  measured: FeedMeasured | undefined,
  rows: RowBytes,
  { registry, hourlyDays }: EstimateContext,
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
    sizes.sample += series.series * pollsPerDay(feed) * (history.days ?? 0);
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

/** Whether a feed's definition and format say, before its first poll, that it is a lot of work. */
function isLargeWork(feed: CatalogFeed): boolean {
  const most = Math.max(
    plannedBy(slotOf(feed), feed)?.totalBytes ?? feed.acquisitionLimits?.bytes ?? 0,
    ...Object.values(feed.endpoints).map(({ maxResponseBytes = 0 }) => maxResponseBytes),
  );
  return slotOf(feed).kind === "measurements" || most >= LARGE_BYTES;
}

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
  const polled = feed.accessMode !== "on_demand";
  const perDay = (spread: Spread | undefined, declared: Amount): Amount =>
    polled && spread ? times(spread, pollsPerDay(feed)) : declared;
  const databaseWritesPerDay = polled ? writesPerDay(feed, now, measured, ctx) : UNKNOWN;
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
  const lane = laneOf(slotOf(feed).lane ?? "small", measured?.receivedBytes?.high ?? 0, lanes);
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
    requestsPerDay: perDay(measured?.requests, declaredRequests(feed)),
    downloadPerDay: perDay(measured?.receivedBytes, declaredDownload(feed)),
    databaseWritesPerDay,
    deviceWritesPerDay,
    storedBytes: storedBytes(feed, now, measured, rows, ctx),
    ...(Object.keys(budget).length > 0 ? { budget } : {}),
    acquires: acquiresOf(feed, facts.footprint, measured, capacity.area),
    lane,
    large: lane !== "small" || isLargeWork(feed),
    ageSec: took
      ? {
          low: 0,
          high: schedule.slowestCadenceSec + seconds(took.high),
          basis: "measured",
        }
      : polled
        ? { low: 0, high: schedule.slowestCadenceSec, basis: "declared" }
        : { low: 0, high: feed.onDemand?.ttlSec ?? schedule.cadenceSec, basis: "declared" },
    // A start spreads its first polls over a minute, and more where many share a host.
    recoverySec: took
      ? { low: seconds(took.low), high: 60 + seconds(took.high), basis: "measured" }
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

const totalsOf = (feeds: readonly FeedCost[]) =>
  Object.fromEntries(
    DIMENSIONS.map((name) => [name, totalOf(feeds.map((feed) => feed[name]))]),
  ) as Record<Dimension, Total>;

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
  const preview: CapacityPreview = {
    feeds: costs,
    totals: totalsOf(costs),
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
  message: string;
  remedy: string;
}

/**
 * Why a change may not go through: it takes more than before, and even the least
 * it can come to is past a declared limit, or the database is at its limit
 * already. Anything that takes less goes through however full things are.
 */
export function overCapacity(after: CapacityPreview, before: CapacityPreview): OverCapacity[] {
  const prior = new Map(
    measuresOf({ ...before, limits: after.limits }).map(({ what, total }) => [what, total]),
  );
  const known = new Set(before.feeds.map(({ id }) => id));
  const grows = after.feeds.some(({ id }) => !known.has(id));
  const found = measuresOf(after).flatMap(({ what, limit, total, remedy }) => {
    const was = prior.get(what)?.low ?? 0;
    return total.low > limit && total.low > was
      ? [{ message: `${what}: at least ${total.low} of ${limit} bytes`, remedy }]
      : [];
  });
  const { databaseBytes: size } = after.limits;
  const room = size === undefined ? undefined : size - reserveOf(after.limits);
  if (room !== undefined && after.databaseBytes > room && grows) {
    found.push({
      message: `the database holds ${after.databaseBytes} of the ${room} bytes it may before its reserve`,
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
    return isUntold(feed) && (was === undefined ? !approved.has(feed.id) : !isUntold(was));
  });
  const large = added.filter((feed) => feed.large).map(({ id }) => id);
  const limits = new Map(
    measuresOf({ ...before, limits: after.limits }).map(({ what, total }) => [what, total]),
  );
  const over = measuresOf(after).flatMap(({ what, limit, total: { low, high } }) => {
    const was = limits.get(what)?.high;
    return high !== undefined && high > limit && low <= limit && (was === undefined || high > was)
      ? [`${what} may come to ${high} of ${limit} bytes`]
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
              "no database size is declared, so nothing holds the instance before its disk is full",
          },
        ]
      : [];
  return [...tight, ...overBudget, ...beyond, ...undeclared];
}
