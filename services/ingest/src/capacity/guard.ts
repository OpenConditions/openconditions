import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { coreLog, createManagedScheduler } from "@openconditions/core/server";
import type postgres from "postgres";
import { type Capacity, reserveOf } from "./limits.js";

/**
 * Keeps the instance from filling its disks. Every place it writes to has a
 * reserve, which only control, withdrawals, health and repair may use. As the
 * room before it shrinks, work stops in an order: what nobody would miss first
 * (raw files, exports, rebuilds, requests a reader causes), then the collection of
 * readings and registers, and last that of closures, hazards and other events.
 * Work that stops says so; nothing selected is thinned, kept for less long or
 * reported as current. It goes on once there is clearly room again, not at the
 * first byte.
 */

/** How little room a place has, from enough to none but for its reserve. */
export const PRESSURES = ["none", "tight", "full", "critical"] as const;
export type Pressure = (typeof PRESSURES)[number];

/** The places the service writes to: its database, and the volumes of its raw files and its exports. */
const PLACES = ["database", "raw", "archive"] as const;
export type Place = (typeof PLACES)[number];

/** Work that takes room, the most expendable first. */
export type Work = "capture" | "export" | "rebuild" | "demand" | "readings" | "events";

/** From which pressure of a place on each work stops. */
const STOPS: Readonly<Record<Work, Partial<Record<Place, Pressure>>>> = {
  capture: { database: "tight", raw: "tight" },
  export: { database: "tight", archive: "tight" },
  rebuild: { database: "tight" },
  demand: { database: "tight" },
  readings: { database: "full" },
  events: { database: "critical" },
};

/** The free bytes below which each pressure begins, in reserves. */
const BEGINS: Readonly<Record<Exclude<Pressure, "none">, number>> = {
  tight: 2,
  full: 1,
  critical: 0.5,
};

/** A pressure ends only this much above where it began. */
const EASES = 1.25;

/** A volume's reserve: a tenth of it, and no more than this. */
const MOST_RESERVED = 5 * 2 ** 30;

export interface Room {
  free: number;
  reserve: number;
}

const atLeast = (a: Pressure, b: Pressure) => PRESSURES.indexOf(a) >= PRESSURES.indexOf(b);

/** The pressure of a place with this much room, which had `before`. */
export function pressureOf({ free, reserve }: Room, before: Pressure): Pressure {
  const standing = (["critical", "full", "tight"] as const).find(
    (level) => free < BEGINS[level] * reserve * (atLeast(before, level) ? EASES : 1),
  );
  return standing ?? "none";
}

/** Work that was not begun, or was ended, for want of room. */
export class NoRoom extends Error {
  /** `bytes` is what a large job would have written; 0 where its size was not what stopped it. */
  constructor(
    message: string,
    readonly bytes = 0,
  ) {
    super(message);
  }
}

/** Reads how much room each place has; one that cannot be told is left out. */
export type RoomReader = () => Promise<Partial<Record<Place, Room>>>;

/** The room of the volume `dir` lies on, or will once it is made. */
async function volumeRoom(dir: string): Promise<Room | undefined> {
  for (let path = dir; ; path = dirname(path)) {
    try {
      const { bavail, blocks, bsize } = await statfs(path);
      return { free: bavail * bsize, reserve: Math.min((blocks * bsize) / 10, MOST_RESERVED) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || path === dirname(path))
        return undefined;
    }
  }
}

/**
 * The room as this process can see it: its own volumes by asking them, and the
 * database against the size its operator declared. A database's disk is never
 * judged by the volumes here, which may be another machine's.
 */
export function roomReader(
  sql: postgres.Sql,
  limits: () => Capacity,
  dirs: { raw: string; archive?: string },
): RoomReader {
  return async () => {
    const capacity = limits();
    const [raw, archive] = await Promise.all([
      volumeRoom(dirs.raw),
      dirs.archive === undefined ? undefined : volumeRoom(dirs.archive),
    ]);
    let database: Room | undefined;
    if (capacity.databaseBytes !== undefined) {
      const [row] = await sql<{ bytes: string }[]>`
        SELECT pg_database_size(current_database()) AS bytes`;
      const free = capacity.databaseBytes - Number(row?.bytes ?? 0);
      database = { free, reserve: reserveOf(capacity) };
    }
    return {
      ...(database ? { database } : {}),
      ...(raw ? { raw } : {}),
      ...(archive ? { archive } : {}),
    };
  };
}

/** How often the room is looked at, and how old a look may be that a large job begins on. */
const CHECK_MS = 30_000;
const FRESH_MS = 5_000;

export class StorageGuard {
  readonly #read: RoomReader;
  readonly #now: () => number;
  readonly #rooms = new Map<Place, Room>();
  readonly #pressures = new Map<Place, Pressure>();
  readonly #eased = new Set<() => void>();
  #lookedAt = Number.NEGATIVE_INFINITY;
  #looking: Promise<void> | undefined;

  constructor(read: RoomReader, now: () => number = () => performance.now()) {
    this.#read = read;
    this.#now = now;
  }

  /** Looks now and then every half minute, until the returned function is called. */
  start(): () => void {
    void this.look();
    const scheduler = createManagedScheduler();
    scheduler.every("storage-guard", CHECK_MS, () => void this.look(), { unref: true });
    return () => scheduler.close();
  }

  /** Looks at the room. A look that fails changes nothing: what was known stands. */
  look(): Promise<void> {
    this.#looking ??= this.#read()
      .then((rooms) => {
        this.#lookedAt = this.#now();
        this.#take(rooms);
      })
      .catch((err: unknown) => coreLog.warn("[storage] could not look at the room left:", err))
      .finally(() => {
        this.#looking = undefined;
      });
    return this.#looking;
  }

  #take(rooms: Partial<Record<Place, Room>>): void {
    let eased = false;
    for (const place of PLACES) {
      const room = rooms[place];
      const before = this.pressure(place);
      if (room === undefined) {
        this.#rooms.delete(place);
        this.#pressures.delete(place);
        eased ||= before !== "none";
        continue;
      }
      this.#rooms.set(place, room);
      const after = pressureOf(room, before);
      this.#pressures.set(place, after);
      if (after === before) continue;
      const worse = !atLeast(before, after);
      eased ||= !worse;
      const left = `${Math.round(room.free / 1e6)} MB before its limit, ${Math.round(room.reserve / 1e6)} MB of them reserved`;
      coreLog[worse ? "error" : "info"](`[storage] ${place}: ${before} -> ${after} (${left})`);
    }
    if (eased) for (const tell of this.#eased) tell();
  }

  pressure(place: Place): Pressure {
    return this.#pressures.get(place) ?? "none";
  }

  /** Every place that is looked at, for the metrics. */
  places(): { place: Place; pressure: Pressure; free: number }[] {
    return [...this.#rooms].map(([place, { free }]) => ({
      place,
      pressure: this.pressure(place),
      free,
    }));
  }

  /** Counts what was written since the last look, so a stream is stopped while it runs, not after. */
  wrote(place: Place, bytes: number): void {
    const room = this.#rooms.get(place);
    if (room === undefined) return;
    this.#take({
      ...Object.fromEntries(this.#rooms),
      [place]: { ...room, free: room.free - bytes },
    });
  }

  /** Why work may not go on now; undefined when it may. */
  holds(work: Work): string | undefined {
    for (const [place, from] of Object.entries(STOPS[work]) as [Place, Pressure][]) {
      if (atLeast(this.pressure(place), from)) {
        return `held: the ${place === "database" ? "database" : `${place} volume`} is ${this.pressure(place)} on room`;
      }
    }
    return undefined;
  }

  /**
   * Looks again where the last look is old, and throws {@link NoRoom} unless the
   * work may begin and `bytes` of it leave the reserve of `place` alone.
   */
  async admit(work: Work, place: Place = "database", bytes = 0): Promise<void> {
    if (this.#now() - this.#lookedAt > FRESH_MS) await this.look();
    this.check(work);
    const lacking = this.lacks(place, bytes);
    if (lacking !== undefined) throw new NoRoom(lacking, bytes);
  }

  /** Why `bytes` have no place in `place` now; undefined when they leave its reserve alone. */
  lacks(place: Place, bytes: number): string | undefined {
    const room = this.#rooms.get(place);
    return room !== undefined && room.free - bytes < room.reserve
      ? `held: it takes ${bytes} bytes, and the ${place} has not that much room`
      : undefined;
  }

  /** Throws {@link NoRoom} where the work may not go on. */
  check(work: Work): void {
    const held = this.holds(work);
    if (held !== undefined) throw new NoRoom(held);
  }

  /** Calls `tell` whenever some place has more room than before; returns how to stop that. */
  onEased(tell: () => void): () => void {
    this.#eased.add(tell);
    return () => this.#eased.delete(tell);
  }
}
