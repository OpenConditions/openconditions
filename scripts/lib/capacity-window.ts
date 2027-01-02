/**
 * What an instance wrote and did in a window of time, from two looks at its
 * counters, and two such windows held against each other. Each counter is a
 * layer of its own: what the database logs, what it writes to its tables and what
 * the device receives overlap, so they stand beside each other and are never
 * added up.
 */

type Row = { kind: string } & Record<string, unknown>;

/** One look at every counter. */
export interface Snapshot {
  at: string;
  /** The rows of scripts/snapshot-observation-writes.sql. */
  rows: readonly Row[];
  /** Bytes the device under the database has received, for everything on it. */
  deviceBytes?: number;
  /** Bytes the database's container has written, and the most memory it ever took. */
  cgroup?: { writtenBytes?: number; memoryPeakBytes?: number };
}

/** What one source's polls came to in a window, as its attempts say. */
export interface SourceWork {
  source: string;
  polls: number;
  failed: number;
  held: number;
  requests: number;
  receivedBytes: number;
  walBytes: number;
  /** The longest the source went without a successful poll. */
  longestGapSec: number | null;
}

const number = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const rowOf = (snapshot: Snapshot, kind: string): Row =>
  snapshot.rows.find((row) => row.kind === kind) ?? { kind };
const record = (value: unknown) => (value ?? {}) as Record<string, unknown>;

/** What a table holds, as an operator thinks of it. */
const CONTENTS: readonly [what: string, tables: RegExp][] = [
  ["latest readings", /^observation_latest$/],
  ["samples", /^observation(?:_r\d.*)?$/],
  ["summaries", /^observation_rollup/],
  ["events", /^(?:federation_outbox|record_event)/],
  ["records", /^(?:situation|feature|offer)/],
  ["road speeds", /^(?:segment_|sensor_|travel_time|road_)/],
  ["received from peers", /^peer_/],
  ["bookkeeping", /^(?:source_|dispatch_|provider_|on_demand_|ingest_|raw_payload|contributor_)/],
];
const contentOf = (table: string): string =>
  CONTENTS.find(([, tables]) => tables.test(table))?.[0] ?? "other";

interface TableWrites {
  inserts: number;
  updates: number;
  /** Updates that touched no index. */
  hot: number;
  deletes: number;
}

/** What one window came to. */
export interface Window {
  from: string;
  to: string;
  hours: number;
  /** Why its figures cannot be used: a restart, a reset, or another setting half way. */
  broken: string[];
  walBytes: number;
  fullPageImages: number;
  checkpoints: { timed: number; requested: number };
  relationWriteBytes: number;
  temporaryWriteBytes: number;
  deviceBytes?: number;
  containerBytes?: number;
  memoryPeakBytes?: number;
  databaseGrowthBytes: number;
  writes: Record<string, TableWrites>;
  selection: unknown;
  settings: Record<string, unknown>;
  /** Series kept, by property and part. */
  series: Record<string, number>;
  work: SourceWork[];
}

const settingsOf = (snapshot: Snapshot): Record<string, unknown> =>
  Object.fromEntries(
    snapshot.rows
      .filter(({ kind }) => kind === "setting")
      .map(({ name, setting, unit }) => [
        String(name),
        `${String(setting)}${unit ? ` ${String(unit)}` : ""}`,
      ]),
  );

const ioBytes = (snapshot: Snapshot, object: string): number =>
  snapshot.rows
    .filter(({ kind, stats }) => kind === "io" && record(stats)["object"] === object)
    .reduce((sum, { stats }) => {
      const { write_bytes, extend_bytes } = record(stats);
      return sum + number(write_bytes) + number(extend_bytes);
    }, 0);

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The window between the first and the last of `snapshots`, looked through for anything that breaks it. */
export function windowOf(snapshots: readonly Snapshot[], work: readonly SourceWork[] = []): Window {
  const first = snapshots[0];
  const last = snapshots.at(-1);
  if (first === undefined || last === undefined || first === last) {
    throw new Error("a window takes two snapshots");
  }
  const broken = new Set<string>();
  const selectionOf = (s: Snapshot) => {
    const { release, feeds } = rowOf(s, "selection");
    return { release, feeds };
  };
  for (const next of snapshots.slice(1)) {
    const [was, is] = [rowOf(first, "identity"), rowOf(next, "identity")];
    if (!same(was["postmaster_start"], is["postmaster_start"]))
      broken.add("the database restarted");
    if (!same(was["database_stats_reset"], is["database_stats_reset"])) {
      broken.add("its statistics were reset");
    }
    if (!same(settingsOf(first), settingsOf(next))) broken.add("a database setting changed");
    if (!same(selectionOf(first), selectionOf(next))) broken.add("the selection changed");
  }
  const delta = (read: (s: Snapshot) => number) => Math.max(0, read(last) - read(first));
  const stat = (kind: string, name: string) => (s: Snapshot) =>
    number(record(rowOf(s, kind)["stats"])[name]);

  const tables = (s: Snapshot) =>
    new Map(
      s.rows.filter(({ kind }) => kind === "table").map((row) => [String(row["table"]), row]),
    );
  const before = tables(first);
  const writes: Record<string, TableWrites> = {};
  for (const [name, row] of tables(last)) {
    const was = before.get(name);
    // A partition created meanwhile, or created again, counts from nothing.
    const prior = was && was["oid"] === row["oid"] ? was : undefined;
    const content = contentOf(name);
    const into = writes[content] ?? { inserts: 0, updates: 0, hot: 0, deletes: 0 };
    writes[content] = into;
    const gained = (key: string) => Math.max(0, number(row[key]) - number(prior?.[key]));
    into.inserts += gained("inserts");
    into.updates += gained("updates");
    into.hot += gained("hot_updates");
    into.deletes += gained("deletes");
  }
  const series: Record<string, number> = {};
  for (const row of last.rows.filter(({ kind }) => kind === "series")) {
    const key = `${String(row["property"])}${row["component"] === true ? " (by lane or part)" : ""}`;
    series[key] = (series[key] ?? 0) + number(row["series"]);
  }
  const optional = (read: (s: Snapshot) => number | undefined, name: string) =>
    read(first) === undefined || read(last) === undefined
      ? {}
      : { [name]: delta((s) => read(s) ?? 0) };
  const memoryPeakBytes = last.cgroup?.memoryPeakBytes;
  return {
    from: first.at,
    to: last.at,
    hours: (Date.parse(last.at) - Date.parse(first.at)) / 3_600_000,
    broken: [...broken],
    walBytes: delta(stat("wal", "wal_bytes")),
    fullPageImages: delta(stat("wal", "wal_fpi")),
    checkpoints: {
      timed: delta(stat("checkpointer", "num_timed")),
      requested: delta(stat("checkpointer", "num_requested")),
    },
    relationWriteBytes: delta((s) => ioBytes(s, "relation")),
    temporaryWriteBytes: delta((s) => ioBytes(s, "temp relation")),
    ...optional((s) => s.deviceBytes, "deviceBytes"),
    ...optional((s) => s.cgroup?.writtenBytes, "containerBytes"),
    ...(memoryPeakBytes === undefined ? {} : { memoryPeakBytes }),
    databaseGrowthBytes:
      number(rowOf(last, "size")["database"]) - number(rowOf(first, "size")["database"]),
    writes,
    selection: selectionOf(last),
    settings: settingsOf(last),
    series,
    work: [...work],
  };
}

/** How far two windows may be apart and still be held against each other. */
const MATCH = { hours: 0.02, startMin: 30, polls: 0.05 };

const DAY_MIN = 1440;
const minuteOfDay = (at: string) => (Date.parse(at) / 60_000) % DAY_MIN;

/** Why two windows do not measure the same conditions, but for the one thing that was changed. */
export function mismatches(baseline: Window, candidate: Window): string[] {
  const found = [
    ...baseline.broken.map((why) => `baseline: ${why}`),
    ...candidate.broken.map((why) => `candidate: ${why}`),
  ];
  if (Math.abs(candidate.hours / baseline.hours - 1) > MATCH.hours) {
    found.push(
      `they are ${baseline.hours.toFixed(2)} and ${candidate.hours.toFixed(2)} hours long`,
    );
  }
  const apart = Math.abs(minuteOfDay(baseline.from) - minuteOfDay(candidate.from));
  if (Math.min(apart, DAY_MIN - apart) > MATCH.startMin) {
    found.push("they begin at different times of the day");
  }
  const changed = [
    ...(same(baseline.selection, candidate.selection) ? [] : ["the selection"]),
    ...Object.keys({ ...baseline.settings, ...candidate.settings }).filter(
      (name) => !same(baseline.settings[name], candidate.settings[name]),
    ),
  ];
  if (changed.length > 1) found.push(`more than one thing differs: ${changed.join(", ")}`);
  const polls = new Map(baseline.work.map(({ source, polls: n }) => [source, n]));
  for (const { source, polls: n } of candidate.work) {
    const was = polls.get(source);
    if (was !== undefined && Math.abs(n - was) > Math.max(1, was * MATCH.polls)) {
      found.push(`${source} was polled ${was} and ${n} times`);
    }
  }
  return found;
}

/**
 * Device bytes for each byte of write-ahead log, which an operator can declare so
 * that previews tell device writes. `idle` is a window of the same machine
 * without the instance, whose writes are everybody else's.
 */
export function deviceFactor(window: Window, idle?: Window): number | undefined {
  if (window.deviceBytes === undefined || window.walBytes === 0) return undefined;
  const others =
    idle?.deviceBytes === undefined ? 0 : (idle.deviceBytes / idle.hours) * window.hours;
  return Math.max(0, window.deviceBytes - others) / window.walBytes;
}

const GB = 1e9;
const perDay = (n: number, { hours }: Window) => (n / hours) * 24;
const size = (n: number) => `${(n / GB).toFixed(3)} GB`;

/** One line for each layer: the baseline, the candidate and the change, each for a day. */
export function comparison(baseline: Window, candidate: Window): string[] {
  const line = (what: string, a: number | undefined, b: number | undefined) => {
    if (a === undefined || b === undefined) return `| ${what} | not measured | not measured | |`;
    const [x, y] = [perDay(a, baseline), perDay(b, candidate)];
    const change = x === 0 ? "" : `${y >= x ? "+" : ""}${(((y - x) / x) * 100).toFixed(1)}%`;
    return `| ${what} | ${size(x)} | ${size(y)} | ${change} |`;
  };
  const rows = (what: string, a = 0, b = 0) =>
    `| ${what} | ${Math.round(perDay(a, baseline))} | ${Math.round(perDay(b, candidate))} | |`;
  const contents = [
    ...new Set([...Object.keys(baseline.writes), ...Object.keys(candidate.writes)]),
  ];
  const rowsOf = (writes: TableWrites | undefined) =>
    writes === undefined ? 0 : writes.inserts + writes.updates + writes.deletes;
  const sum = (window: Window, of: (work: SourceWork) => number) =>
    window.work.reduce((total, work) => total + of(work), 0);
  return [
    "| For a day | Baseline | Candidate | Change |",
    "| --- | ---: | ---: | ---: |",
    line("Device, everything on it", baseline.deviceBytes, candidate.deviceBytes),
    line("Database container", baseline.containerBytes, candidate.containerBytes),
    line("Write-ahead log", baseline.walBytes, candidate.walBytes),
    line("Tables and indexes", baseline.relationWriteBytes, candidate.relationWriteBytes),
    line("Temporary files", baseline.temporaryWriteBytes, candidate.temporaryWriteBytes),
    line(
      "Downloads",
      sum(baseline, (w) => w.receivedBytes),
      sum(candidate, (w) => w.receivedBytes),
    ),
    line("Database growth", baseline.databaseGrowthBytes, candidate.databaseGrowthBytes),
    rows("Checkpoints on time", baseline.checkpoints.timed, candidate.checkpoints.timed),
    rows("Checkpoints forced", baseline.checkpoints.requested, candidate.checkpoints.requested),
    rows(
      "Failed polls",
      sum(baseline, (w) => w.failed),
      sum(candidate, (w) => w.failed),
    ),
    rows(
      "Polls held for room",
      sum(baseline, (w) => w.held),
      sum(candidate, (w) => w.held),
    ),
    ...contents
      .sort()
      .map((what) =>
        rows(
          `Rows written: ${what}`,
          rowsOf(baseline.writes[what]),
          rowsOf(candidate.writes[what]),
        ),
      ),
  ];
}
