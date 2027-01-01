import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NoRoom,
  type Place,
  pressureOf,
  type Room,
  roomReader,
  StorageGuard,
} from "../capacity/guard.js";
import { guardedArchive } from "../capacity/guarded-archive.js";
import { decodeRoom, heldPoll } from "../capacity/held-polls.js";
import { FeedJob } from "../feed-job.js";
import { FeedMetrics } from "../feed-metrics.js";
import { FeedStatusStore } from "../feed-status.js";
import type { RunResult } from "../pipeline/run.js";
import { recordUnpolled } from "../pipeline/source-status.js";
import type { RawArchive } from "../raw/archive.js";
import { repoFeed } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  recordUnpolled: vi.fn(async () => {}),
}));

const GB = 1e9;
let rooms: Partial<Record<Place, Room>>;
let clock: number;
let guard: StorageGuard;
const database = (free: number) => {
  rooms = { ...rooms, database: { free: free * GB, reserve: 10 * GB } };
  return guard.look();
};
beforeEach(() => {
  vi.mocked(recordUnpolled).mockClear();
  clock = 0;
  rooms = {};
  guard = new StorageGuard(
    async () => rooms,
    () => clock,
  );
});

const READINGS = repoFeed("fi-fintraffic-flow");
const EVENTS = repoFeed("fi-digitraffic-events");

describe("the pressure of a place", () => {
  it("begins at shares of its reserve and ends only clearly above them", () => {
    const at = (free: number, before: Parameters<typeof pressureOf>[1]) =>
      pressureOf({ free, reserve: 100 }, before);
    expect([250, 199, 99, 49, -5].map((free) => at(free, "none"))).toEqual([
      "none",
      "tight",
      "full",
      "critical",
      "critical",
    ]);
    // Around a threshold it does not change back and forth.
    expect(at(201, "tight")).toBe("tight");
    expect(at(249, "tight")).toBe("tight");
    expect(at(250, "tight")).toBe("none");
    expect(at(110, "full")).toBe("full");
    expect(at(130, "full")).toBe("tight");
  });
});

describe("what stops for want of room", () => {
  it("is the most expendable first, and what people are warned by last", async () => {
    const held = async (free: number) => {
      await database(free);
      return (["capture", "export", "rebuild", "demand", "readings", "events"] as const).filter(
        (work) => guard.holds(work) !== undefined,
      );
    };
    expect(await held(40)).toEqual([]);
    expect(await held(19)).toEqual(["capture", "export", "rebuild", "demand"]);
    expect(await held(9)).toEqual(["capture", "export", "rebuild", "demand", "readings"]);
    expect(heldPoll(READINGS, guard)).toBe("held: the database is full on room");
    expect(heldPoll(EVENTS, guard)).toBeUndefined();
    expect(await held(4)).toHaveLength(6);
    expect(await held(26)).toEqual([]);
  });

  it("is nothing where no limit is declared, and stays as it was while nobody can look", async () => {
    await guard.look();
    expect(guard.holds("capture")).toBeUndefined();
    await database(9);
    const blind = vi.spyOn(console, "warn").mockImplementation(() => {});
    rooms = Object.defineProperty({}, "database", {
      get: () => {
        throw new Error("the database is away");
      },
    });
    await guard.look();
    expect(guard.holds("readings")).toBeDefined();
    blind.mockRestore();
  });

  it("is checked anew before a decode, and a large one has to fit beside the reserve", async () => {
    await database(50);
    const room = decodeRoom(guard, READINGS);
    await expect(room({ bytes: 16_000_000, large: true })).resolves.toBeUndefined();
    await expect(room({ bytes: 41 * GB, large: true })).rejects.toThrow(NoRoom);
    // It filled up while the payload waited for its turn.
    rooms = { database: { free: 9 * GB, reserve: 10 * GB } };
    clock = 60_000;
    await expect(room({ bytes: 16_000_000, large: true })).rejects.toThrow("full on room");
    await expect(room({ bytes: 1, large: false })).rejects.toThrow("full on room");
    await expect(decodeRoom(guard, EVENTS)({ bytes: 1, large: false })).resolves.toBeUndefined();
  });
});

describe("a raw file", () => {
  it("is dropped in the middle of its stream, and the poll goes on", async () => {
    rooms = { raw: { free: 2_000_100, reserve: 1_000_000 } };
    await guard.look();
    const written: number[] = [];
    const finished: unknown[] = [];
    const archive: RawArchive = {
      capture: vi.fn(async () => {}),
      writer: async () => ({
        write: (chunk) => void written.push(chunk.length),
        commit: async () => ({ storageKey: "k", bytesStored: 1, created: true }),
        abort: async () => {},
      }),
      finish: async (_meta, _writer, digest) => void finished.push(digest),
    };
    const guarded = guardedArchive(archive, guard);
    const writer = await guarded.writer({} as never);
    for (const size of [60, 60, 60]) writer?.write(Buffer.alloc(size));
    expect(written).toEqual([60]);
    await guarded.finish({} as never, writer!, { sha256: "x" } as never);
    expect(finished).toEqual([undefined]);
    // While it stays short, none is begun.
    expect(await guarded.writer({} as never)).toBeUndefined();
    await guarded.capture({} as never, Buffer.alloc(1), {} as never);
    expect(archive.capture).not.toHaveBeenCalled();
  });
});

describe("a feed without room", () => {
  const jobs: FeedJob[] = [];
  afterEach(() => {
    for (const job of jobs.splice(0)) job.stop();
  });

  it("asks nothing, says so once, and polls again when there is room", async () => {
    const metrics = new FeedMetrics();
    metrics.watchStorage(guard);
    const statusStore = new FeedStatusStore();
    const runSource = vi.fn(async () => ({ count: 1, durationMs: 1 }));
    const job = new FeedJob(READINGS, {
      sql: {} as never,
      statusStore,
      deps: { sql: {} as never, authority: stubAuthority() } as never,
      held: (bytes) => heldPoll(READINGS, guard, bytes),
      metrics,
      runSource,
    });
    jobs.push(job);
    await database(9);
    await job.trigger();
    await job.trigger();
    expect(runSource).not.toHaveBeenCalled();
    expect(job.waitsForRoom).toBe(true);
    expect(recordUnpolled).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordUnpolled).mock.calls[0]?.[3]).toMatchObject({
      outcome: "held",
      error: "held: the database is full on room",
    });
    const text = await metrics.registry.metrics();
    expect(text).toMatch(/feed_poll_total\{[^}]*outcome="held"[^}]*\} 2/);
    expect(text).toContain('openconditions_storage_pressure{place="database"} 2');

    const eased = vi.fn();
    guard.onEased(eased);
    await database(40);
    expect(eased).toHaveBeenCalledTimes(1);
    await job.trigger();
    expect(runSource).toHaveBeenCalledTimes(1);
    expect(job.waitsForRoom).toBe(false);
  });

  it("does not fetch again what had no room before it fits", async () => {
    const runSource = vi
      .fn<() => Promise<RunResult>>()
      .mockResolvedValueOnce({ count: 0, durationMs: 1, error: "held", held: { bytes: 41 * GB } })
      .mockResolvedValue({ count: 1, durationMs: 1 });
    const job = new FeedJob(READINGS, {
      sql: {} as never,
      statusStore: new FeedStatusStore(),
      deps: { sql: {} as never, authority: stubAuthority() } as never,
      held: (bytes) => heldPoll(READINGS, guard, bytes),
      runSource,
    });
    jobs.push(job);
    await database(50);
    await job.trigger();
    expect(job.hasRoomAgain).toBe(false);
    await job.trigger();
    expect(runSource).toHaveBeenCalledTimes(1);
    // The poll has said so itself.
    expect(recordUnpolled).not.toHaveBeenCalled();

    await database(60);
    expect(job.hasRoomAgain).toBe(true);
    await job.trigger();
    expect(runSource).toHaveBeenCalledTimes(2);
    expect(job.waitsForRoom).toBe(false);
  });
});

describe("the room that is read", () => {
  it("is the database's against its declared size, and a volume's own before its folder is made", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oc-room-"));
    try {
      const sql = (async () => [{ bytes: "150" }]) as never;
      const read = (databaseBytes?: number) =>
        roomReader(sql, () => (databaseBytes ? { databaseBytes } : {}), {
          raw: join(dir, "not", "there"),
        })();
      expect((await read(1000)).database).toEqual({ free: 850, reserve: 100 });
      const undeclared = await read();
      expect(undeclared.database).toBeUndefined();
      expect(undeclared.raw?.free).toBeGreaterThan(0);
      expect(undeclared).not.toHaveProperty("archive");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
