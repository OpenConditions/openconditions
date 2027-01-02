import type { CatalogFeed } from "@openconditions/ingest-framework";
import { Counter, Gauge, Histogram, Registry } from "@prometheus-io/client";
import { PRESSURES, type StorageGuard } from "./capacity/guard.js";
import type { Attention } from "./instance/attention.js";
import type { RunResult } from "./pipeline/run-types.js";
import type { SourcePollOutcome, SourceStatusReader } from "./pipeline/source-status.js";
import type { StatusDeps } from "./status-route.js";

/** Bounded by the catalogue: never a record id, a URL or an error message. */
const FEED_LABELS = ["feed", "domain"] as const;
type FeedLabel = (typeof FEED_LABELS)[number];

type MeteredFeed = Pick<CatalogFeed, "id" | "domain">;

/** From a small unchanged answer to the four-hour budget of the slowest acquisition. */
const DURATION_BUCKETS_SEC = [0.5, 1, 5, 15, 60, 300, 900, 3600, 14_400];

/** What the feeds this process answers for need their operator for. */
export type AttentionReader = () => Promise<ReadonlyMap<string, Attention>>;

const labelsOf = (feed: MeteredFeed) => ({ feed: feed.id, domain: feed.domain });

/** The outcome a finished poll is counted under, failed when it only names an error. */
function outcomeOf(
  result: Pick<RunResult, "outcome" | "error" | "superseded">,
): SourcePollOutcome | "superseded" {
  if (result.superseded) return "superseded";
  return result.outcome ?? (result.error === undefined ? "changed" : "failed");
}

/**
 * The Prometheus metrics of the feeds this process schedules. Polls are
 * counted in memory, from zero at each start. Feed health restates the
 * durable status `GET /feeds/status` serves, so it survives a restart;
 * `refreshStatus` copies it here, and a scrape reads memory alone. Only
 * scheduled feeds are reported, and those that wait for their operator instead. One
 * process answers for each feed, so the processes of a split deployment never
 * report the same feed twice.
 */
export class FeedMetrics {
  readonly registry = new Registry();
  readonly #scheduled = new Map<string, MeteredFeed>();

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
  readonly #waiting = new Gauge({
    name: "openconditions_feed_waiting",
    help: "1 for a selected feed that needs its operator, by what for; absent for any other.",
    labelNames: ["feed", "reason"] as const,
    registers: [this.registry],
  });
  readonly #statusRefreshed = new Gauge({
    name: "openconditions_feed_status_refresh_timestamp_seconds",
    help: "When the feed health gauges were last read from the database; 0 until they have been.",
    registers: [this.registry],
  });

  #gauge(name: string, help: string): Gauge<FeedLabel> {
    return new Gauge({ name, help, labelNames: FEED_LABELS, registers: [this.registry] });
  }

  /** Reports `feed` from now on, its counters at zero so their first increase shows. */
  schedule(feed: MeteredFeed): void {
    const labels = labelsOf(feed);
    this.#scheduled.set(feed.id, feed);
    this.#polls.inc({ ...labels, outcome: "failed" }, 0);
    this.#records.inc(labels, 0);
    this.#inProgress.set(labels, 0);
  }

  /** Reports `feed` no longer: another process polls it now, or nobody does. Its counters stay. */
  unschedule(feed: MeteredFeed): void {
    if (!this.#scheduled.delete(feed.id)) return;
    const labels = labelsOf(feed);
    for (const gauge of [
      this.#inProgress,
      this.#lastSuccess,
      this.#freshnessDeadline,
      this.#consecutiveFailures,
    ]) {
      gauge.remove(labels);
    }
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
      // No endpoint was due, or the work was not admitted: the tick polled nothing.
      if ("count" in result && (result.notDue || result.refused)) return;
      this.#polls.inc({ ...labels, outcome: outcomeOf(result) });
      this.#duration.observe(labels, (performance.now() - startedAt) / 1000);
      if ("count" in result) this.#records.inc(labels, result.count);
    };
  }

  /** Counts a tick that began no poll: the previous one still ran, or there is no room for it. */
  skip(feed: MeteredFeed, outcome: "skipped_overlap" | "held"): void {
    this.#polls.inc({ ...labelsOf(feed), outcome });
  }

  /** Reports how much room each place has whenever it is scraped. */
  watchStorage(guard: Pick<StorageGuard, "places">): void {
    const labelNames = ["place"] as const;
    const registers = [this.registry];
    new Gauge({
      name: "openconditions_storage_pressure",
      help: "How short of room a place is: 0 none, 1 tight, 2 full, 3 critical.",
      labelNames,
      registers,
      collect() {
        this.reset();
        for (const { place, pressure } of guard.places()) {
          this.set({ place }, PRESSURES.indexOf(pressure));
        }
      },
    });
    new Gauge({
      name: "openconditions_storage_free_bytes",
      help: "The bytes left before a place is at its limit, its reserve included.",
      labelNames,
      registers,
      collect() {
        this.reset();
        for (const { place, free } of guard.places()) this.set({ place }, free);
      },
    });
  }

  /** Reports what `GET /status` says of the whole process whenever it is scraped. */
  watchInstance({ recovering, halted }: Pick<StatusDeps, "recovering" | "halted">): void {
    const flag = (name: string, help: string, is: () => boolean) =>
      new Gauge({
        name,
        help,
        registers: [this.registry],
        collect() {
          this.set(is() ? 1 : 0);
        },
      });
    flag(
      "openconditions_importers_halted",
      "1 while no importer works here, so that nothing new comes in, else 0.",
      halted,
    );
    flag(
      "openconditions_recovery_held",
      "1 while the restored instance is held, asks nothing and serves nothing, else 0.",
      recovering,
    );
  }

  /** Copies what the feeds wait for, and the durable status of the scheduled ones, into the gauges. */
  async refreshStatus(
    read: SourceStatusReader,
    readAttention: AttentionReader = async () => new Map(),
  ): Promise<void> {
    const [statuses, attention] = await Promise.all([read(), readAttention()]);
    this.#waiting.reset();
    for (const [feed, reason] of attention) this.#waiting.set({ feed, reason }, 1);
    for (const { id } of this.#scheduled.values()) {
      if (statuses.get(id)?.heldReason === undefined || attention.has(id)) continue;
      this.#waiting.set({ feed: id, reason: "held" satisfies Attention }, 1);
    }
    for (const feed of this.#scheduled.values()) {
      const status = statuses.get(feed.id);
      if (!status) continue;
      const labels = labelsOf(feed);
      this.#consecutiveFailures.set(labels, status.consecutiveFailures);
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
