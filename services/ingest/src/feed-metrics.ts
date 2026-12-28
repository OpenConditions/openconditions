import {
  type AggregatorReport,
  type AggregatorReports,
  type CatalogFeed,
  RECORD_SKIP_REASONS,
  VALUE_SKIP_REASONS,
} from "@openconditions/ingest-framework";
import { Counter, Gauge, Histogram, Registry } from "@prometheus-io/client";
import type { RunResult } from "./pipeline/run-types.js";
import type { SourcePollOutcome, SourceStatusReader } from "./pipeline/source-status.js";

/** Bounded by the catalogue: never a record id, a URL or an error message. */
const FEED_LABELS = ["feed", "domain"] as const;
type FeedLabel = (typeof FEED_LABELS)[number];

type MeteredFeed = Pick<CatalogFeed, "id" | "domain">;

const AGGREGATOR_LABELS = [...FEED_LABELS, "aggregator"] as const;

/**
 * The aggregator names a feed may add as labels. The source writes them, so
 * their form and number are bounded: a name past either is not reported.
 */
const AGGREGATOR_NAME = /^[a-z0-9][a-z0-9_.-]{0,39}$/i;
const MAX_AGGREGATORS = 20;

const SKIP_REASONS = [...RECORD_SKIP_REASONS, ...VALUE_SKIP_REASONS];

/** From a small unchanged answer to the four-hour budget of the slowest acquisition. */
const DURATION_BUCKETS_SEC = [0.5, 1, 5, 15, 60, 300, 900, 3600, 14_400];

const labelsOf = (feed: MeteredFeed) => ({ feed: feed.id, domain: feed.domain });

/** The outcome a finished poll is counted under, failed when it only names an error. */
function outcomeOf(result: Pick<RunResult, "outcome" | "error">): SourcePollOutcome {
  return result.outcome ?? (result.error === undefined ? "changed" : "failed");
}

/**
 * The Prometheus metrics of the feeds this process schedules. Polls are
 * counted in memory, from zero at each start. Feed health restates the
 * durable status `GET /feeds/status` serves, so it survives a restart;
 * `refreshStatus` copies it here, and a scrape reads memory alone. Only
 * scheduled feeds are reported, and one process polls each feed, so the
 * processes of a split deployment never report the same feed twice.
 */
export class FeedMetrics {
  readonly registry = new Registry();
  readonly #scheduled = new Map<string, MeteredFeed>();
  /** The aggregators each feed has reported since the process started. */
  readonly #aggregators = new Map<string, Set<string>>();

  readonly #polls = new Counter({
    name: "openconditions_feed_poll_total",
    help: "Polls finished or skipped since the process started, by outcome.",
    labelNames: [...FEED_LABELS, "outcome"] as const,
    registers: [this.registry],
  });
  readonly #duration = new Histogram({
    name: "openconditions_feed_poll_duration_seconds",
    help: "Duration of finished polls, from fetch to publication.",
    labelNames: FEED_LABELS,
    buckets: DURATION_BUCKETS_SEC,
    registers: [this.registry],
  });
  readonly #records = new Counter({
    name: "openconditions_feed_records_written_total",
    help: "New, changed and restored records written since the process started.",
    labelNames: FEED_LABELS,
    registers: [this.registry],
  });
  readonly #inProgress = this.#gauge(
    "openconditions_feed_poll_in_progress",
    "1 while a poll of the feed runs, else 0.",
  );
  readonly #lastSuccess = this.#gauge(
    "openconditions_feed_last_success_timestamp_seconds",
    "When the publisher last answered a poll successfully; absent until it has.",
  );
  readonly #freshnessDeadline = this.#gauge(
    "openconditions_feed_freshness_deadline_timestamp_seconds",
    "When the feed's data goes stale unless a poll renews it; absent until one has.",
  );
  readonly #consecutiveFailures = this.#gauge(
    "openconditions_feed_consecutive_failures",
    "Failed polls since the last success.",
  );
  readonly #rejected = this.#gauge(
    "openconditions_feed_last_rejected_records",
    "Source records the last poll that parsed could not use.",
  );
  readonly #skipped = new Gauge({
    name: "openconditions_feed_last_skipped_records",
    help: "Source records or values the last poll that parsed left unread, by reason.",
    labelNames: [...FEED_LABELS, "reason"] as const,
    registers: [this.registry],
  });
  readonly #aggregatorRecords = this.#aggregatorGauge(
    "openconditions_feed_aggregator_records",
    "Records of the aggregator in the feed's last parsed payload; 0 once it is gone from it.",
  );
  readonly #aggregatorUnplaced = this.#aggregatorGauge(
    "openconditions_feed_aggregator_unplaced_records",
    "Of the aggregator's records, those of a subject the feed's own base does not hold.",
  );
  readonly #aggregatorContradicted = this.#aggregatorGauge(
    "openconditions_feed_aggregator_contradicted_subjects",
    "Subjects the aggregator states otherwise than another one does, published as unknown.",
  );
  readonly #aggregatorNewest = this.#aggregatorGauge(
    "openconditions_feed_aggregator_newest_record_timestamp_seconds",
    "The newest time the aggregator gives a record; keeps its last value once it is gone.",
  );
  readonly #statusRefreshed = new Gauge({
    name: "openconditions_feed_status_refresh_timestamp_seconds",
    help: "When the feed health gauges were last read from the database; 0 until they have been.",
    registers: [this.registry],
  });

  #gauge(name: string, help: string): Gauge<FeedLabel> {
    return new Gauge({ name, help, labelNames: FEED_LABELS, registers: [this.registry] });
  }

  #aggregatorGauge(name: string, help: string): Gauge<(typeof AGGREGATOR_LABELS)[number]> {
    return new Gauge({ name, help, labelNames: AGGREGATOR_LABELS, registers: [this.registry] });
  }

  /** Reports `feed` from now on, its counters at zero so their first increase shows. */
  schedule(feed: MeteredFeed): void {
    const labels = labelsOf(feed);
    this.#scheduled.set(feed.id, feed);
    this.#polls.inc({ ...labels, outcome: "failed" }, 0);
    this.#records.inc(labels, 0);
    this.#inProgress.set(labels, 0);
  }

  /** Marks a poll as running until the returned function is first given its result. */
  startPoll(feed: MeteredFeed): (result: RunResult | { error: string }) => void {
    const labels = labelsOf(feed);
    const startedAt = performance.now();
    let running = true;
    this.#inProgress.set(labels, 1);
    return (result) => {
      if (!running) return;
      running = false;
      this.#inProgress.set(labels, 0);
      // No endpoint was due: the tick did no poll work.
      if ("notDue" in result && result.notDue) return;
      this.#polls.inc({ ...labels, outcome: outcomeOf(result) });
      this.#duration.observe(labels, (performance.now() - startedAt) / 1000);
      if (!("count" in result)) return;
      this.#records.inc(labels, result.count);
      if (result.aggregators) this.#reportAggregators(feed, result.aggregators);
    };
  }

  /** Sets each aggregator's gauges; one reported before and gone from the payload has no records. */
  #reportAggregators(feed: MeteredFeed, reports: AggregatorReports): void {
    const known = this.#aggregators.get(feed.id) ?? new Set();
    this.#aggregators.set(feed.id, known);
    for (const name of Object.keys(reports).sort()) {
      if (known.size < MAX_AGGREGATORS && AGGREGATOR_NAME.test(name)) known.add(name);
    }
    const gone: AggregatorReport = { records: 0, unplaced: 0, contradicted: 0 };
    for (const aggregator of known) {
      const labels = { ...labelsOf(feed), aggregator };
      const report = Object.hasOwn(reports, aggregator) ? (reports[aggregator] ?? gone) : gone;
      this.#aggregatorRecords.set(labels, report.records);
      this.#aggregatorUnplaced.set(labels, report.unplaced);
      this.#aggregatorContradicted.set(labels, report.contradicted);
      if (report.newestAt) {
        this.#aggregatorNewest.set(labels, Date.parse(report.newestAt) / 1000);
      }
    }
  }

  /** Counts a tick skipped because the feed's previous poll still ran. */
  skipOverlap(feed: MeteredFeed): void {
    this.#polls.inc({ ...labelsOf(feed), outcome: "skipped_overlap" });
  }

  /** Copies the durable status of the scheduled feeds into the health gauges. */
  async refreshStatus(read: SourceStatusReader): Promise<void> {
    const statuses = await read();
    for (const feed of this.#scheduled.values()) {
      const status = statuses.get(feed.id);
      if (!status) continue;
      const labels = labelsOf(feed);
      this.#consecutiveFailures.set(labels, status.consecutiveFailures);
      if (status.lastRejected !== undefined) this.#rejected.set(labels, status.lastRejected);
      for (const reason of SKIP_REASONS) {
        this.#skipped.set({ ...labels, reason }, status.lastSkipped?.[reason] ?? 0);
      }
      if (status.lastNetworkSuccessAt) {
        this.#lastSuccess.set(labels, Date.parse(status.lastNetworkSuccessAt) / 1000);
      }
      if (status.freshnessDeadline) {
        this.#freshnessDeadline.set(labels, Date.parse(status.freshnessDeadline) / 1000);
      }
    }
    this.#statusRefreshed.set(Date.now() / 1000);
  }
}
