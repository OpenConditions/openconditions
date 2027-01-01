import type postgres from "postgres";
import { SLOTS } from "../importers/registry.js";
import type { Capacity } from "./limits.js";
import type { OverLimit } from "./over-limit.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** What the polls of one feed took in the last 24 hours. */
export interface FeedUse {
  id: string;
  /** It carries closures, warnings or other events, which no daily limit stops. */
  events: boolean;
  role: string;
  download: number;
  wal: number;
  cpuMs: number;
  /** Something of it came through a client that does not count. */
  unmeasured: boolean;
  /** The highest memory peak one of its polls raised its process to. */
  raisedTo?: number;
}

/** What was really used in the last 24 hours: by feeds, and by everything that is no poll. */
export interface DayUse {
  feeds: readonly FeedUse[];
  other: { download: number; wal: number; cpuMs: number };
  /** The memory peak of each process, as its last poll read it. */
  peaks: ReadonlyMap<string, number>;
}

export const limitsDays = (limits: Capacity) =>
  limits.downloadPerDay !== undefined ||
  limits.databaseWritesPerDay !== undefined ||
  limits.deviceWritesPerDay !== undefined ||
  limits.cpuMsPerDay !== undefined ||
  limits.peakMemoryBytes !== undefined;

/** What the other processes took of memory at most, beside one of `role`. */
export const peaksBeside = (peaks: DayUse["peaks"], role: string): number =>
  [...peaks].reduce((sum, [other, peak]) => sum + (other === role ? 0 : peak), 0);

export async function readDayUse(sql: Sql): Promise<DayUse> {
  const rows = await sql<
    {
      id: string;
      slot: string | null;
      poll: boolean;
      role: string;
      download: string | null;
      wal: string | null;
      cpu: number | null;
      unmeasured: boolean | null;
      raised: string | null;
    }[]
  >`
    SELECT a.source AS id, s.domain || '/' || s.format AS slot, a.purpose = 'poll' AS poll,
           (array_agg(a.role ORDER BY a.attempted_at DESC))[1] AS role,
           sum(a.received_bytes) AS download, sum(a.wal_bytes) AS wal,
           sum((a.poll_work->>'cpuMs')::float8) AS cpu,
           bool_or(a.requests > 0 AND a.received_bytes IS NULL) AS unmeasured,
           max((a.poll_work->>'peakMemoryBytes')::bigint)
             FILTER (WHERE a.poll_work ? 'raisedMemory') AS raised
      FROM conditions.source_poll_attempt a LEFT JOIN conditions.source s ON s.id = a.source
     WHERE a.attempted_at > now() - interval '1 day'
     GROUP BY 1, 2, 3`;
  const peaks = await sql<{ role: string; peak: string }[]>`
    SELECT DISTINCT ON (role) role, poll_work->>'peakMemoryBytes' AS peak
      FROM conditions.source_poll_attempt
     WHERE attempted_at > now() - interval '1 day' AND poll_work ? 'peakMemoryBytes'
     ORDER BY role, attempted_at DESC, id DESC`;
  const other = { download: 0, wal: 0, cpuMs: 0 };
  const feeds: FeedUse[] = [];
  for (const row of rows) {
    const use = {
      download: Number(row.download ?? 0),
      wal: Number(row.wal ?? 0),
      cpuMs: row.cpu ?? 0,
    };
    if (row.poll) {
      feeds.push({
        id: row.id,
        role: row.role,
        events: SLOTS.get(row.slot ?? "")?.kind === "situations",
        unmeasured: row.unmeasured === true,
        ...use,
        ...(row.raised === null ? {} : { raisedTo: Number(row.raised) }),
      });
    } else {
      other.download += use.download;
      other.wal += use.wal;
      other.cpuMs += use.cpuMs;
    }
  }
  return { feeds, other, peaks: new Map(peaks.map(({ role, peak }) => [role, Number(peak)])) };
}

/**
 * Why a feed waits for its daily limits now, if it does. What counts is what was
 * really used: an unusually large answer counts once, and for a day. While the sum
 * is past a limit, as many feeds wait as make up for the excess, those that
 * used the most first. Every other one goes on. Closures, warnings and other events
 * count and never wait. `reads`: what this process can measure of itself, without
 * which a limit for it cannot be kept.
 */
export function waitsForDay(
  id: string,
  { feeds, other, peaks }: DayUse,
  limits: Capacity,
  reads: { cpu: boolean; memory: boolean } = { cpu: true, memory: true },
): OverLimit | undefined {
  const mine = feeds.find((feed) => feed.id === id);
  const factor = limits.deviceWriteFactor;
  const judge = (
    limit: OverLimit["limit"],
    allowed: number | undefined,
    of: (use: Pick<FeedUse, "download" | "wal" | "cpuMs">) => number,
  ): OverLimit | undefined => {
    if (allowed === undefined) return undefined;
    const needs = feeds.reduce((sum, use) => sum + of(use), of(other));
    let excess = needs - allowed;
    if (excess <= 0) return undefined;
    const waiting = feeds
      .filter((use) => !use.events && of(use) > 0)
      .sort((a, b) => of(b) - of(a) || (a.id < b.id ? -1 : 1));
    for (const use of waiting) {
      if (excess <= 0) return undefined;
      if (use.id === id) return { limit, allowed, needs, own: of(use) };
      excess -= of(use);
    }
    // All of them together do not make up for it, so nothing may be added either.
    return excess > 0 ? { limit, allowed, needs, own: mine ? of(mine) : 0 } : undefined;
  };
  if (limits.downloadPerDay !== undefined && mine?.unmeasured)
    return { limit: "downloadPerDay", allowed: limits.downloadPerDay };
  if (limits.deviceWritesPerDay !== undefined && factor === undefined)
    return { limit: "deviceWritesPerDay", allowed: limits.deviceWritesPerDay };
  if (limits.cpuMsPerDay !== undefined && !reads.cpu)
    return { limit: "cpuMsPerDay", allowed: limits.cpuMsPerDay };
  if (limits.peakMemoryBytes !== undefined && !reads.memory)
    return { limit: "peakMemoryBytes", allowed: limits.peakMemoryBytes };
  const over =
    judge("downloadPerDay", limits.downloadPerDay, (use) => use.download) ??
    judge("databaseWritesPerDay", limits.databaseWritesPerDay, (use) => use.wal) ??
    judge("deviceWritesPerDay", limits.deviceWritesPerDay, (use) => use.wal * (factor ?? 0)) ??
    judge("cpuMsPerDay", limits.cpuMsPerDay, (use) => use.cpuMs);
  if (over || limits.peakMemoryBytes === undefined || mine?.raisedTo === undefined) return over;
  // A cgroup's peak stays until it restarts. Only who raised it past the limit waits for that.
  const needs = peaksBeside(peaks, mine.role) + mine.raisedTo;
  return needs > limits.peakMemoryBytes
    ? { limit: "peakMemoryBytes", allowed: limits.peakMemoryBytes, needs, own: mine.raisedTo }
    : undefined;
}
