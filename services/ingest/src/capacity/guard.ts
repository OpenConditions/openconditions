import { randomUUID } from "node:crypto";
import { stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { coreLog, createManagedScheduler } from "@openconditions/core/server";
import type postgres from "postgres";
import { type Capacity, reserveOf } from "./limits.js";
import {
  type Allocation,
  type Hold,
  NoRoom,
  PLACES,
  Reservations,
  type SharedStorage,
} from "./reservations.js";
import { MAX_FRONTIER_AGE_SEC, maintenanceOf } from "./sizing.js";
import { databaseLoad } from "./telemetry.js";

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

export type Place = (typeof PLACES)[number];

/** Work that takes room, the most expendable first. */
export type Work =
  "capture" | "export" | "rebuild" | "scratch" | "demand" | "readings" | "events" | "bulk";

/** From which pressure of a place on each work stops. */
const STOPS: Readonly<Record<Work, Partial<Record<Place, Pressure>>>> = {
  capture: { database: "tight", raw: "tight" },
  export: { database: "tight", archive: "tight" },
  rebuild: { database: "tight" },
  scratch: { scratch: "tight" },
  demand: { database: "tight" },
  readings: { database: "full" },
  bulk: { database: "full" },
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
  volume?: string;
  rollupLagSec?: number;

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

export { NoRoom };

/**
 * Reads how much room each place has: null for one that could not be told just now,
 * and nothing of one that no limit is declared for.
 */
export type RoomReader = (
  tx?: postgres.TransactionSql,
) => Promise<Partial<Record<Place, Room | null>>>;

/** The room of the volume `dir` lies on, or will once it is made. */
async function volumeRoom(dir: string): Promise<Room | null> {
  for (let path = dir; ; path = dirname(path)) {
    try {
      const [{ bavail, blocks, bsize }, { dev }] = await Promise.all([statfs(path), stat(path)]);
      return {
        volume: `device:${dev}`,
        free: bavail * bsize,
        reserve: Math.min((blocks * bsize) / 10, MOST_RESERVED),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || path === dirname(path)) {
        coreLog.warn(`[storage] could not look at the volume of ${dir}:`, err);
        return null;
      }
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
  return async (tx) => {
    const capacity = tx
      ? ((await tx<{ capacity: Capacity }[]>`SELECT capacity FROM conditions.instance_state`)[0]
          ?.capacity ?? limits())
      : limits();
    const [raw, archive, scratch] = await Promise.all([
      volumeRoom(dirs.raw),
      dirs.archive === undefined ? undefined : volumeRoom(dirs.archive),
      volumeRoom(tmpdir()),
    ]);
    const { databaseBytes } = capacity;
    const database =
      databaseBytes === undefined
        ? undefined
        : await databaseLoad(tx ?? sql).then(
            (load) => ({
              free: databaseBytes - load.databaseBytes - maintenanceOf(capacity),
              reserve: reserveOf(capacity),
              ...(load.rollupLagSec === undefined ? {} : { rollupLagSec: load.rollupLagSec }),
            }),
            (err: unknown) => {
              coreLog.warn("[storage] could not ask for the database's size:", err);
              return null;
            },
          );
    return {
      ...(database === undefined ? {} : { database }),
      raw,
      scratch,
      ...(archive === undefined ? {} : { archive }),
    };
  };
}

/** How often the room is looked at, and how old a look may be that a large job begins on. */
const CHECK_MS = 30_000;
const FRESH_MS = 5_000;
/** What was seen of a place longer ago than this says nothing of it any more. */
const STALE_MS = 3 * CHECK_MS;

export class StorageGuard {
  readonly #read: RoomReader;
  readonly #book: Reservations;
  readonly #now: () => number;
  readonly #rooms = new Map<Place, Room>();
  readonly #pressures = new Map<Place, Pressure>();
  /** When the room of each place that is watched was last seen; never yet: minus infinity. */
  readonly #seen = new Map<Place, number>();
  readonly #looked = new Set<() => void>();
  #lookedAt = Number.NEGATIVE_INFINITY;
  #looking: Promise<void> | undefined;

  constructor(
    read: RoomReader,
    now: () => number = () => performance.now(),
    shared?: SharedStorage,
  ) {
    this.#book = new Reservations(shared);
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

  /**
   * Looks at the room, and tells whoever waits for some ({@link onLook}). What was
   * known of a place that could not be looked at stands for a little while.
   */
  look(): Promise<void> {
    this.#looking ??= this.#book
      .inspect(this.#read, (rooms) => {
        this.#lookedAt = this.#now();
        for (const place of PLACES) {
          const room = rooms[place];
          if (room) this.#seen.set(place, this.#lookedAt);
          else if (room === undefined) this.#seen.delete(place);
          else if (!this.#seen.has(place)) this.#seen.set(place, Number.NEGATIVE_INFINITY);
        }
        this.#take(rooms);
        for (const tell of this.#looked) tell();
      })
      .catch((err: unknown) => coreLog.warn("[storage] could not look at the room left:", err))
      .finally(() => {
        this.#looking = undefined;
      });
    return this.#looking;
  }

  /** A check started before adoption may still be reading the old limits. */
  async limitsChanged(): Promise<void> {
    await this.#looking;
    await this.look();
  }

  #take(rooms: Partial<Record<Place, Room | null>>): void {
    for (const place of PLACES) {
      const room = rooms[place];
      if (room === null) continue;
      const before = this.#pressures.get(place) ?? "none";
      if (room === undefined) {
        this.#rooms.delete(place);
        this.#pressures.delete(place);
        continue;
      }
      this.#rooms.set(place, room);
      const after = pressureOf(room, before);
      this.#pressures.set(place, after);
      if (after === before) continue;
      const worse = !atLeast(before, after);
      const left = `${Math.round(room.free / 1e6)} MB before its limit, ${Math.round(room.reserve / 1e6)} MB of them reserved`;
      coreLog[worse ? "error" : "info"](`[storage] ${place}: ${before} -> ${after} (${left})`);
    }
  }

  /** Whether a place is watched and nobody could look at it for too long. */
  #isStale(place: Place): boolean {
    const seen = this.#seen.get(place);
    return seen !== undefined && this.#now() - seen > STALE_MS;
  }

  /**
   * How little room a place has. One nobody could look at for a while counts as
   * tight at least: what can wait does, and what people are warned by goes on.
   */
  pressure(place: Place): Pressure {
    const known = this.#pressures.get(place) ?? "none";
    return known === "none" && this.#isStale(place) ? "tight" : known;
  }

  /** Every place that is looked at, for the metrics. */
  places(): { place: Place; pressure: Pressure; free: number }[] {
    return [...this.#rooms].map(([place, { free }]) => ({
      place,
      pressure: this.pressure(place),
      free,
    }));
  }

  /** An optional stream must reserve its whole allowance before opening. */
  captureRoom(): number {
    const room = this.#rooms.get("raw");
    return room ? Math.max(0, Math.floor(room.free - BEGINS.tight * room.reserve)) : 0;
  }

  /** Counts what was written since the last look, so a stream is stopped while it runs, not after. */
  wrote(place: Place, bytes: number): void {
    const room = this.#rooms.get(place);
    if (room === undefined) return;
    this.#take(
      Object.fromEntries(
        [...this.#rooms].map(([key, other]) => [
          key,
          key === place || (room.volume !== undefined && room.volume === other.volume)
            ? { ...other, free: other.free - bytes }
            : other,
        ]),
      ),
    );
  }

  /** Without a limit an operator has to set one; with one, its storage has to answer again. */
  #unknownDatabase(what: string): Hold {
    return this.#seen.has("database")
      ? { reason: "unmeasured", message: `held: ${what} needs current storage telemetry` }
      : { reason: "no_limit", message: `held: ${what} needs a database limit` };
  }

  /** Why work may not go on now; undefined when it may. */
  holds(work: Work): Hold | undefined {
    if (work === "rebuild" && (!this.#rooms.has("database") || this.#isStale("database")))
      return this.#unknownDatabase("a rebuild");
    if (work === "bulk") {
      const database = this.#rooms.get("database");
      if (!database || this.#isStale("database"))
        return this.#unknownDatabase("a high-volume poll");
      if ((database.rollupLagSec ?? 0) > MAX_FRONTIER_AGE_SEC)
        return { reason: "rollups", message: "held: hourly rollups are more than a day behind" };
    }
    for (const [place, from] of Object.entries(STOPS[work]) as [Place, Pressure][]) {
      if (atLeast(this.pressure(place), from)) {
        const what = place === "database" ? "database" : `${place} volume`;
        return this.#isStale(place)
          ? {
              reason: "unmeasured",
              message: `held: nobody could look at the room of the ${what} for a while`,
            }
          : {
              reason: "no_room",
              message: `held: the ${what} is ${this.pressure(place)} on room`,
            };
      }
    }
    return undefined;
  }

  /**
   * Looks again where the last look is old, and throws {@link NoRoom} unless the
   * work may begin and `bytes` of it leave the reserve of `place` alone.
   */
  async admit(work: Work, place: Place = "database", bytes = 0): Promise<Allocation | undefined> {
    if (bytes === 0) {
      if (this.#now() - this.#lookedAt > FRESH_MS) await this.look();
      this.check(work);
      return;
    }
    const id = randomUUID();
    const unseen = (size: number) =>
      new NoRoom("unmeasured", `held: nobody could look at the room of the ${place}`, size);
    const reserve = async (size: number, replacing: boolean) => {
      if (!Number.isSafeInteger(size) || size <= 0)
        throw new NoRoom("unmeasured", "held: invalid storage estimate");
      const started = this.#now();
      await this.#book
        .inspect(
          this.#read,
          (rooms) => {
            if (this.#now() - started > FRESH_MS)
              throw new NoRoom("unmeasured", "held: stale storage measurement", size);
            const room = rooms[place];
            for (const key of PLACES) {
              if (rooms[key]) this.#seen.set(key, this.#now());
              else if (rooms[key] === undefined) this.#seen.delete(key);
            }
            if (room === null || (room === undefined && place !== "database")) {
              throw unseen(size);
            }
            this.#take(rooms);
            this.check(work);
            const lacking = this.lacks(place, size, work);
            if (lacking) throw new NoRoom(lacking.reason, lacking.message, size);
            this.wrote(place, size);
          },
          { id, place, bytes: size },
          replacing,
        )
        .catch((err: unknown) => {
          if (err instanceof NoRoom) throw new NoRoom(err.reason, err.message, err.bytes, place);
          coreLog.warn("[storage] reservation failed:", err);
          throw unseen(size);
        });
    };
    await reserve(bytes, false);
    return {
      resize: (size) => reserve(size, true),
      hold: (tx) => this.#book.hold(id, tx),
      release: async () => {
        await this.#book.release(id);
        this.#lookedAt = Number.NEGATIVE_INFINITY;
      },
    };
  }

  /** Why `bytes` have no place in `place` now; undefined when they leave its reserve alone. */
  lacks(place: Place, bytes: number, work?: Work): Hold | undefined {
    if (bytes > 0 && this.#isStale(place)) {
      return {
        reason: "unmeasured",
        message: `held: it takes ${bytes} bytes, and nobody could look at the room of the ${place} for a while`,
      };
    }
    const room = this.#rooms.get(place);
    return room !== undefined && room.free - bytes < room.reserve * (work === "events" ? 0.5 : 1)
      ? {
          reason: "no_room",
          message: `held: it takes ${bytes} bytes, and the ${place} has not that much room`,
        }
      : undefined;
  }

  /** Throws {@link NoRoom} where the work may not go on. */
  check(work: Work): void {
    const held = this.holds(work);
    if (held !== undefined) throw new NoRoom(held.reason, held.message);
  }

  /**
   * Calls `tell` after every look, whether or not a pressure changed: who waits for
   * so many bytes may have them long before that. Returns how to stop it.
   */
  onLook(tell: () => void): () => void {
    this.#looked.add(tell);
    return () => this.#looked.delete(tell);
  }
}
