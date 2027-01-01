import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import postgres from "postgres";
import {
  comparison,
  deviceFactor,
  mismatches,
  type Snapshot,
  type SourceWork,
  type Window,
  windowOf,
} from "./lib/capacity-window.js";

/**
 * Measures what an instance writes on its real hardware, over windows that can be
 * held against each other, and how long it takes to come back. It reads the
 * database and counter files and changes neither; see docs/capacity.md.
 */

const USAGE = `usage: pnpm qualify:capacity watch --name <window> --out <dir> [--hours 24] [--every 900]
                    [--device <disk>] [--cgroup <dir>] [--device-bytes-file <file>]
       pnpm qualify:capacity compare --out <dir> <baseline> <candidate> [--idle <window>]
       pnpm qualify:capacity recovery --out <dir> --name <run> [--timeout-min 60]

DATABASE_URL names the ingest database. Keep <dir> on another disk.`;

const SNAPSHOT_SQL = fileURLToPath(new URL("snapshot-observation-writes.sql", import.meta.url));

interface Meters {
  /** A disk of this Linux host, such as nvme0n1. */
  device?: string | undefined;
  /** A file that holds the device's written bytes, where something else reads them. */
  deviceBytesFile?: string | undefined;
  /** The cgroup v2 directory of the database's container. */
  cgroup?: string | undefined;
}

const SECTOR = 512;

function deviceBytes({ device, deviceBytesFile }: Meters): number | undefined {
  if (deviceBytesFile !== undefined) return Number(readFileSync(deviceBytesFile, "utf8").trim());
  if (device === undefined) return undefined;
  if (!/^[a-z0-9-]+$/i.test(device)) throw new Error(`--device: "${device}" is no disk name`);
  // The seventh field counts the sectors written, always of 512 bytes.
  const written = readFileSync(`/sys/class/block/${device}/stat`, "utf8").trim().split(/\s+/)[6];
  return Number(written) * SECTOR;
}

function cgroupOf({ cgroup }: Meters): Snapshot["cgroup"] {
  if (cgroup === undefined) return undefined;
  const read = (name: string) => {
    const path = join(cgroup, name);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };
  const written = [...(read("io.stat") ?? "").matchAll(/\bwbytes=(\d+)/g)];
  const peak = read("memory.peak");
  return {
    ...(written.length > 0
      ? { writtenBytes: written.reduce((sum, [, bytes]) => sum + Number(bytes), 0) }
      : {}),
    ...(peak === undefined ? {} : { memoryPeakBytes: Number(peak) }),
  };
}

/** One look at every counter there is. */
export async function takeSnapshot(sql: postgres.Sql, meters: Meters = {}): Promise<Snapshot> {
  const device = deviceBytes(meters);
  const cgroup = cgroupOf(meters);
  const answers = (await sql
    .unsafe(readFileSync(SNAPSHOT_SQL, "utf8"))
    .simple()) as unknown as Record<string, Snapshot["rows"][number]>[][];
  const rows = answers.flatMap((answer) => answer.flatMap((row) => Object.values(row)));
  // The database's clock, which the attempts of a window are stamped by as well.
  const at = rows.find(({ kind }) => kind === "identity")?.["at"];
  if (typeof at !== "string") throw new Error("the database did not say what time it is");
  return {
    at: new Date(at).toISOString(),
    rows,
    ...(device === undefined ? {} : { deviceBytes: device }),
    ...(cgroup === undefined ? {} : { cgroup }),
  };
}

/** What each source's polls came to between two instants. */
export async function readWork(sql: postgres.Sql, from: string, to: string): Promise<SourceWork[]> {
  const rows = await sql<Record<keyof SourceWork, string>[]>`
    WITH polls AS (
      SELECT source, attempted_at, outcome, network_validated, requests, received_bytes, wal_bytes
        FROM conditions.source_poll_attempt
       WHERE purpose = 'poll' AND attempted_at >= ${from} AND attempted_at < ${to}
         AND outcome NOT IN ('running', 'superseded')
    ), ends AS (
      SELECT source, attempted_at AS at FROM polls WHERE network_validated
      UNION ALL SELECT DISTINCT p.source, e.at FROM polls p,
        (VALUES (${from}::timestamptz), (${to}::timestamptz)) e(at)
    ), gaps AS (
      SELECT source, at - lag(at) OVER (PARTITION BY source ORDER BY at) AS gap FROM ends
    )
    SELECT source, count(*) AS polls,
           count(*) FILTER (WHERE outcome = 'failed') AS failed,
           count(*) FILTER (WHERE outcome = 'held') AS held,
           COALESCE(sum(requests), 0) AS requests,
           COALESCE(sum(received_bytes), 0) AS "receivedBytes",
           COALESCE(sum(wal_bytes), 0) AS "walBytes",
           (SELECT extract(epoch FROM max(g.gap)) FROM gaps g WHERE g.source = polls.source)
             AS "longestGapSec"
      FROM polls GROUP BY source ORDER BY source`;
  return rows.map(({ source, ...counts }) => ({
    source,
    ...(Object.fromEntries(
      Object.entries(counts).map(([name, value]) => [name, Number(value)]),
    ) as Omit<SourceWork, "source">),
  }));
}

const WINDOW_NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;
const pathsOf = (out: string, name: string) => {
  if (!WINDOW_NAME.test(name)) throw new Error(`"${name}" is no window name such as baseline-1`);
  return { snapshots: join(out, `${name}.jsonl`), window: join(out, `${name}.json`) };
};

/** Watches one window from now on, and writes down what it came to. */
export async function watch(
  sql: postgres.Sql,
  options: Meters & {
    name: string;
    out: string;
    ms: number;
    everyMs: number;
    say: (line: string) => void;
  },
): Promise<Window> {
  const { name, out, ms, everyMs, say } = options;
  mkdirSync(out, { recursive: true });
  const paths = pathsOf(out, name);
  if (existsSync(paths.snapshots))
    throw new Error(`${paths.snapshots} exists: name another window`);
  const snapshots: Snapshot[] = [];
  const look = async () => {
    const snapshot = await takeSnapshot(sql, options);
    snapshots.push(snapshot);
    appendFileSync(paths.snapshots, `${JSON.stringify(snapshot)}\n`);
  };
  await look();
  const end = performance.now() + ms;
  say(`watching ${name} until ${new Date(Date.now() + ms).toISOString()}`);
  while (performance.now() < end) {
    await sleep(Math.min(everyMs, Math.max(0, end - performance.now())));
    // The database may be away for a look, which the window then says.
    await look().catch((err: Error) =>
      say(`no look at ${new Date().toISOString()}: ${err.message}`),
    );
  }
  const [first, last] = [snapshots[0], snapshots.at(-1)];
  const work = await readWork(sql, first?.at ?? "", last?.at ?? "");
  const window = windowOf(snapshots, work);
  writeFileSync(paths.window, `${JSON.stringify(window, null, 2)}\n`);
  for (const why of window.broken) say(`this window cannot be used: ${why}`);
  say(`wrote ${paths.window}`);
  return window;
}

const readWindow = (out: string, name: string) =>
  JSON.parse(readFileSync(pathsOf(out, name).window, "utf8")) as Window;

/** Two windows against each other; false where they do not match. */
export function compare(
  out: string,
  names: { baseline: string; candidate: string; idle?: string | undefined },
  say: (line: string) => void,
): boolean {
  const [baseline, candidate] = [readWindow(out, names.baseline), readWindow(out, names.candidate)];
  const idle = names.idle === undefined ? undefined : readWindow(out, names.idle);
  const apart = mismatches(baseline, candidate);
  for (const line of comparison(baseline, candidate)) say(line);
  say("");
  const factor = deviceFactor(candidate, idle);
  if (factor !== undefined) {
    say(
      idle === undefined
        ? `The device took ${factor.toFixed(2)} bytes for each byte of log, other programs' writes included. Watch an idle window to take those out.`
        : `The device took ${factor.toFixed(2)} bytes for each byte of log. Declare it with --limit device-factor=${factor.toFixed(2)}.`,
    );
  }
  say("These layers overlap. Never add them up.");
  for (const why of apart) say(`Not a match: ${why}`);
  return apart.length === 0;
}

/** What an unclean stop and the start after it came to. */
export interface Recovery {
  stoppedAt: string;
  databaseAwayMs: number;
  /** Publications that were committed before the stop and are gone: there must be none. */
  lost: string[];
  /** Milliseconds from the database's return until each source's first successful poll. */
  sourcesMs: Record<string, number>;
  /** Sources that had none by the end. */
  missing: string[];
}

const ASKED = `SELECT a.source_id FROM conditions.source_approval a
  JOIN conditions.source s ON s.id = a.source_id AND s.access_mode = 'bulk'
  WHERE a.review IS NOT NULL AND a.blocked IS NULL`;

/**
 * Waits for the database to go and come back, which whoever runs this brings
 * about, and then for every polled source to be read again.
 */
export async function recovery(
  connect: () => postgres.Sql,
  options: { timeoutMs: number; everyMs: number; say: (line: string) => void },
): Promise<Recovery> {
  const { timeoutMs, everyMs, say } = options;
  const end = performance.now() + timeoutMs;
  const ask = async <T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T | undefined> => {
    const sql = connect();
    try {
      return await run(sql);
    } catch {
      return undefined;
    } finally {
      await sql.end({ timeout: 1 }).catch(() => {});
    }
  };
  const versions = (sql: postgres.Sql) =>
    sql<{ id: string; version: string }[]>`
      SELECT source_id AS id, version FROM conditions.source_publication`;
  const late = () => {
    if (performance.now() > end) throw new Error("the time is over: nothing more was measured");
  };
  let committed = await ask(versions);
  if (committed === undefined) throw new Error("the database does not answer: start it first");
  say("stop the database uncleanly now, and start it again");
  for (;;) {
    late();
    const now = await ask(versions);
    if (now === undefined) break;
    committed = now;
    await sleep(everyMs);
  }
  const stoppedAt = new Date().toISOString();
  const stopped = performance.now();
  say(`the database went away at ${stoppedAt}`);
  let after = await ask(versions);
  while (after === undefined) {
    late();
    await sleep(everyMs);
    after = await ask(versions);
  }
  const back = performance.now();
  const clock = await ask((sql) => sql<{ at: Date }[]>`SELECT clock_timestamp() AS at`);
  // By the database's clock, and never earlier than it answered.
  const backAt = (clock?.[0]?.at ?? new Date()).toISOString();
  say(`the database answered again after ${Math.round((back - stopped) / 1000)} s`);
  const held = new Map(after.map(({ id, version }) => [id, Number(version)]));
  const lost = committed.filter(({ id, version }) => (held.get(id) ?? 0) < Number(version));
  const sourcesMs: Record<string, number> = {};
  let missing: string[] = [];
  while (performance.now() < end) {
    const rows = await ask((sql) =>
      sql.unsafe<{ id: string; at: Date | null }[]>(
        `SELECT q.source_id AS id, (SELECT min(p.finished_at) FROM conditions.source_poll_attempt p
            WHERE p.source = q.source_id AND p.purpose = 'poll' AND p.network_validated
              AND p.finished_at >= $1) AS at
           FROM (${ASKED}) q ORDER BY 1`,
        [backAt],
      ),
    );
    missing = (rows ?? []).filter(({ at }) => at === null).map(({ id }) => id);
    for (const { id, at } of rows ?? []) {
      if (at !== null) sourcesMs[id] = Math.max(0, at.getTime() - Date.parse(backAt));
    }
    if (rows !== undefined && missing.length === 0) break;
    await sleep(everyMs);
  }
  return {
    stoppedAt,
    databaseAwayMs: Math.round(back - stopped),
    lost: lost.map(({ id }) => id),
    sourcesMs,
    missing,
  };
}

const OPTIONS = {
  name: { type: "string" },
  out: { type: "string" },
  hours: { type: "string", default: "24" },
  every: { type: "string", default: "900" },
  device: { type: "string" },
  "device-bytes-file": { type: "string" },
  cgroup: { type: "string" },
  idle: { type: "string" },
  "timeout-min": { type: "string", default: "60" },
} as const;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: OPTIONS });
  const [command, ...rest] = positionals;
  const { out, name } = values;
  const say = (line: string) => console.info(line);
  const positive = (option: "hours" | "every" | "timeout-min") => {
    const n = Number(values[option]);
    if (!(n > 0)) throw new Error(`--${option} takes a positive number`);
    return n;
  };
  if (out === undefined) throw new Error(USAGE);
  if (command === "compare") {
    const [baseline, candidate] = rest;
    if (baseline === undefined || candidate === undefined) throw new Error(USAGE);
    return compare(out, { baseline, candidate, idle: values.idle }, say) ? 0 : 1;
  }
  const url = process.env["DATABASE_URL"];
  if (name === undefined || !url) throw new Error(USAGE);
  const connect = () => postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
  if (command === "watch") {
    const sql = connect();
    try {
      const window = await watch(sql, {
        name,
        out,
        ms: positive("hours") * 3_600_000,
        everyMs: positive("every") * 1000,
        device: values.device,
        deviceBytesFile: values["device-bytes-file"],
        cgroup: values.cgroup,
        say,
      });
      return window.broken.length === 0 ? 0 : 1;
    } finally {
      await sql.end();
    }
  }
  if (command === "recovery") {
    const timeoutMs = positive("timeout-min") * 60_000;
    const result = await recovery(connect, { timeoutMs, everyMs: 500, say });
    mkdirSync(out, { recursive: true });
    writeFileSync(pathsOf(out, name).window, `${JSON.stringify(result, null, 2)}\n`);
    say(JSON.stringify(result, null, 2));
    return result.lost.length + result.missing.length === 0 ? 0 : 1;
  }
  throw new Error(USAGE);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: Error) => {
      console.error(err.message);
      process.exitCode = 2;
    },
  );
}
