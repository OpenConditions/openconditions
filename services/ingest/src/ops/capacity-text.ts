import { bytes, count } from "../capacity/amounts.js";
import type { Amount, CapacityPreview, FeedCost, Total } from "../capacity/estimate.js";

/** What a selection takes to run, as a terminal shows it: ranges, each with what it rests on. */

function span(sec: number): string {
  if (sec < 120) return `${Math.round(sec)} s`;
  if (sec < 7200) return `${Math.round(sec / 60)} min`;
  return sec < 172_800 ? `${Math.round(sec / 3600)} h` : `${Math.round(sec / 86_400)} days`;
}

const between = (low: number, high: number | undefined, as: (n: number) => string): string => {
  if (high === undefined) return low > 0 ? `at least ${as(low)}` : "unknown";
  const [from, to] = [as(low), as(high)];
  return from === to ? to : `${from} to ${to}`;
};

function amount(value: Amount, as: (n: number) => string, polls?: number): string {
  const range = between(value.low, value.high, as);
  if (value.basis === "unknown") return range === "unknown" ? range : `${range}, the rest unknown`;
  const mean = value.expected === undefined ? "" : `, ${as(value.expected)} on average`;
  return `${range}${mean} (${value.basis === "measured" ? (polls === undefined ? "qualification sample" : `measured over ${polls} polls`) : "declared"})`;
}

function total({ low, high, parts }: Total, as: (n: number) => string): string {
  const { unknown = 0, measured = 0, declared = 0 } = parts;
  const known = [
    ...(measured > 0 ? [`${measured} measured`] : []),
    ...(declared > 0 ? [`${declared} declared`] : []),
    ...(unknown > 0 ? [`${unknown} unknown`] : []),
  ];
  return `${between(low, high, as)} (${known.join(", ") || "no feed"})`;
}

const line = (label: string, value: string) => `  ${label.padEnd(16)} ${value}`;

/** How far a high-volume feed's trial is, and what its operator has to know of it. */
function trialLines({ qualification, retry }: FeedCost): string[] {
  if (!qualification) return [];
  return [
    line("qualification", qualification.replace("_", " ")),
    ...(retry && qualification === "failed"
      ? [
          line(
            "next trial",
            `by itself${retry.after ? ` after ${retry.after}` : " with its next poll"}; ${retry.failures} in a row ended without a measurement`,
          ),
        ]
      : []),
  ];
}

function feedLines(feed: FeedCost): string[] {
  const { acquires, budget, polls } = feed;
  const allowed = [
    ...(budget?.perMinute === undefined ? [] : [`${count(budget.perMinute)} a minute`]),
    ...(budget?.perDay === undefined ? [] : [`${count(budget.perDay)} a day`]),
  ];
  const extent = {
    inside: "within the requested area",
    beyond: "extends beyond the requested area",
    unknown: "extent relative to the requested area unknown",
  };
  const share =
    acquires.area === undefined
      ? ""
      : `, ${extent[acquires.area]}, ${
          acquires.insideArea === undefined
            ? "local share unknown"
            : `${Math.round(acquires.insideArea * 100)}% of current records entirely inside`
        }`;
  return [
    `${feed.id}:`,
    ...trialLines(feed),
    line(
      "CPU per poll",
      amount(feed.cpuMs, (n) => `${count(n)} ms`),
    ),
    line("memory peak", amount(feed.peakMemoryBytes, bytes)),
    line("per output", amount(feed.bytesPerOutput, bytes)),
    line("peer egress", amount(feed.peerEgressPerDay, bytes, polls)),
    line(
      "cold transfer",
      feed.recoveryBytes.expected === undefined
        ? "unknown"
        : `${bytes(feed.recoveryBytes.expected)} in the trial, full recovery unknown`,
    ),
    line(
      "fetches",
      acquires.what === "cell"
        ? "a cell at a time, when it is read"
        : `all of it (${acquires.coverage.join(", ") || "its whole coverage"})${share}`,
    ),
    line(
      "requests a day",
      amount(feed.requestsPerDay, count, polls) +
        (allowed.length > 0 ? `; its publisher allows ${allowed.join(" and ")}` : ""),
    ),
    line("download a day", amount(feed.downloadPerDay, bytes, polls)),
    line("database writes", amount(feed.databaseWritesPerDay, bytes, polls)),
    line("device writes", amount(feed.deviceWritesPerDay, bytes, polls)),
    line("stored", amount(feed.storedBytes, bytes, polls)),
    line("age", amount(feed.ageSec, span, polls)),
    line(
      "after a loss",
      (feed.recoverySec.expected === undefined
        ? "unknown"
        : `trial took ${span(feed.recoverySec.expected)}, full recovery unknown`) +
        (feed.historyDays === undefined ? "" : `; its history fills over ${feed.historyDays} days`),
    ),
  ];
}

/** The cost of a selection: its totals, its feeds when they are asked for, and what may not fit. */
export function capacityLines(capacity: CapacityPreview, options: { feeds: boolean }): string[] {
  const { totals, memory, feeds, limits, databaseBytes, warnings, uncertain, headroom } = capacity;
  if (feeds.length === 0) return [];
  const of = (limit: number | undefined) =>
    limit === undefined ? "; no limit declared" : `; limit ${bytes(limit)}`;
  return [
    `To run ${feeds.length} feed(s):`,
    line("requests a day", total(totals.requestsPerDay, count)),
    line(
      "CPU ms a day",
      total(totals.cpuMsPerDay, count) +
        (limits.cpuMsPerDay === undefined ? "" : `; limit ${count(limits.cpuMsPerDay)}`),
    ),
    line("ingest peak", total(totals.peakMemoryBytes, bytes) + of(limits.peakMemoryBytes)),
    line("peer egress", total(totals.peerEgressPerDay, bytes) + of(limits.peerEgressPerDay)),
    line(
      "working space",
      `${bytes(headroom.requiredBytes)} including reserve, ${bytes(headroom.reservedBytes)} outstanding, ${bytes(headroom.stageBytes)} staging, ${bytes(headroom.walBytes)} WAL, ${bytes(headroom.maintenanceBytes)} maintenance and ${bytes(headroom.growthBytes)} growth`,
    ),
    ...(headroom.rollupLagSec === undefined
      ? []
      : [line("rollup age", span(headroom.rollupLagSec))]),
    line("download a day", total(totals.downloadPerDay, bytes) + of(limits.downloadPerDay)),
    line(
      "database writes",
      total(totals.databaseWritesPerDay, bytes) + of(limits.databaseWritesPerDay),
    ),
    line("device writes", total(totals.deviceWritesPerDay, bytes) + of(limits.deviceWritesPerDay)),
    line(
      "stored",
      `${total(totals.storedBytes, bytes)}; the database is ${bytes(databaseBytes)}${of(limits.databaseBytes)}`,
    ),
    ...memory.map(({ lane, feeds: n, bytes: most }) =>
      line(`${lane} readers`, `up to ${bytes(most)} of heap for ${n} feed(s) (declared)`),
    ),
    ...(options.feeds ? ["", ...feeds.flatMap((feed) => [...feedLines(feed), ""])] : []),
    ...(warnings.length > 0
      ? ["Worth knowing:", ...warnings.map(({ message }) => `  - ${message}`)]
      : []),
    ...(uncertain.length > 0
      ? ["To accept, or to try with less first:", ...uncertain.map((message) => `  - ${message}`)]
      : []),
  ];
}
