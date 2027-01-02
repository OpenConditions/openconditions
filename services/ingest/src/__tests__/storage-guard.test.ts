import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { digestPayload } from "@openconditions/ingest-framework";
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
import { heldPoll } from "../capacity/held-polls.js";
import { scratchWriter } from "../capacity/jobs.js";
import type { Hold } from "../capacity/reservations.js";
import { FeedJob } from "../feed-job.js";
import { FeedMetrics } from "../feed-metrics.js";
import { FeedStatusStore } from "../feed-status.js";
import { acquisitionBudget } from "../pipeline/acquisition-budget.js";
import type { RunResult } from "../pipeline/run.js";
import { recordUnpolled } from "../pipeline/source-status.js";
import { throughTee } from "../pipeline/teed-body.js";
import type { RawArchive } from "../raw/archive.js";
import { archivingTee } from "../raw/stream-tee.js";
import { repoFeed } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  recordUnpolled: vi.fn(async () => {}),
}));

const GB = 1e9;
let rooms: Partial<Record<Place, Room | null>>;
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

it("rechecks a newly declared database limit even during an older check", async () => {
  const read = vi.fn(async () => rooms).mockResolvedValueOnce({});
  const active = new StorageGuard(read);
  const earlier = active.look();
  const changed = active.limitsChanged();
  rooms = { database: { free: 90 * GB, reserve: 10 * GB } };
  await Promise.all([earlier, changed]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(active.holds("bulk")).toBeUndefined();
});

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
  it("rechecks a growing scratch file before the next window and stops even within a window on cancellation", async () => {
    const mib = 2 ** 20;
    rooms = { scratch: { free: 64 * mib, reserve: 16 * mib } };
    const claim = await guard.admit("scratch", "scratch", 16 * mib);
    const abort = new AbortController();
    const write = scratchWriter(claim!, abort.signal);
    try {
      await write(16 * mib);
      rooms.scratch = { free: 30 * mib, reserve: 16 * mib };
      await expect(write(1)).rejects.toThrow(NoRoom);
      await expect(write(1)).rejects.toThrow(NoRoom);
      rooms.scratch = { free: 64 * mib, reserve: 16 * mib };
      await write(1);
      abort.abort(new Error("job retired"));
      await expect(write(1)).rejects.toThrow("job retired");
    } finally {
      await claim!.release();
    }
    await guard.look();
    expect(guard.places()[0]?.free).toBe(64 * mib);
  });

  it("charges scratch to its actual device and keeps the control reserve available", async () => {
    const shared = { volume: "tmp", free: 300, reserve: 100 };
    rooms = { database: { free: 300, reserve: 100 }, scratch: shared, raw: shared };
    const scratch = await guard.admit("scratch", "scratch", 150);
    await expect(guard.admit("capture", "raw", 100)).rejects.toThrow(NoRoom);
    const event = await guard.admit("events", "database", 240);
    await event!.release();
    await scratch!.release();
    await expect(guard.admit("capture", "raw", 100)).resolves.toBeDefined();
    rooms.scratch = { volume: "other", free: 110, reserve: 100 };
    await expect(guard.admit("scratch", "scratch", 1)).rejects.toThrow(NoRoom);
  });

  it("holds the first allocation through refresh and only settles its own once", async () => {
    const mib = 2 ** 20;
    rooms = { database: { free: 300 * mib, reserve: 100 * mib } };
    await guard.look();
    const results = await Promise.allSettled(
      [1, 2].map(() => guard.admit("readings", "database", 150 * mib)),
    );
    const taken = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    expect(taken).toHaveLength(1);
    await guard.look();
    expect(guard.places()[0]?.free).toBe(150 * mib);
    await expect(taken[0]!.resize(201 * mib)).rejects.toThrow(NoRoom);
    const control = await guard.admit("events", "database", 60 * mib);
    await taken[0]!.release();
    await taken[0]!.release();
    await guard.look();
    expect(guard.places()[0]?.free).toBe(240 * mib);
    await control!.release();
    await expect(guard.admit("readings", "database", 150 * mib)).resolves.toBeDefined();
  });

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
    expect(heldPoll(READINGS, guard)).toEqual({
      reason: "no_room",
      message: "held: the database is full on room",
    });
    expect(heldPoll(EVENTS, guard)).toBeUndefined();
    expect(await held(4)).toHaveLength(6);
    expect(await held(26)).toEqual([]);
  });

  it("is nothing where no limit is declared, and stays as it was while nobody can look", async () => {
    await guard.look();
    expect(guard.holds("capture")).toBeUndefined();
    await database(9);
    rooms = { database: null };
    clock = 200_000;
    await guard.look();
    expect(guard.holds("readings")).toEqual({
      reason: "unmeasured",
      message: "held: nobody could look at the room of the database for a while",
    });
    // No limit is declared any more.
    rooms = {};
    await guard.look();
    expect(guard.holds("readings")).toBeUndefined();
  });

  it("says whether a large poll lacks a limit, a look or room", async () => {
    const reason = () => guard.holds("bulk")?.reason;
    await guard.look();
    expect(reason()).toBe("no_limit");
    await database(500);
    expect(reason()).toBeUndefined();
    rooms = { database: null };
    clock = 200_000;
    await guard.look();
    expect(reason()).toBe("unmeasured");
    rooms = { database: { free: 500 * GB, reserve: 10 * GB, rollupLagSec: 200_000 } };
    await guard.look();
    expect(reason()).toBe("rollups");
    await database(9);
    expect(reason()).toBe("no_room");
  });

  it("is what can wait once nobody could look for a while, however much room there was", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await database(500);
    const stopped = () =>
      (["capture", "export", "rebuild", "demand", "readings", "events"] as const).filter(
        (work) => guard.holds(work) !== undefined,
      );
    for (const fails of [
      // The place answers nothing, or the whole look does not come back.
      async () => {
        rooms = { database: null };
        await guard.look();
      },
      async () => {
        rooms = { database: null };
        rooms = Object.defineProperty({}, "database", {
          get: () => {
            throw new Error("away");
          },
        });
        await guard.look();
      },
    ]) {
      await database(500);
      const seen = clock;
      clock = seen + 89_000;
      await fails();
      expect(stopped()).toEqual([]);
      clock = seen + 91_000;
      await fails();
      expect(stopped()).toEqual(["capture", "export", "rebuild", "demand"]);
      expect(guard.pressure("database")).toBe("tight");
      // A large write is not begun on what was seen long ago either.
      await expect(guard.admit("events", "database", 1)).rejects.toThrow("nobody could look");
      await expect(guard.admit("events")).resolves.toBeUndefined();
      await database(500);
      expect(stopped()).toEqual([]);
    }
    // One that could never be looked at is not taken to be empty.
    rooms = { raw: null };
    await guard.look();
    expect(guard.holds("capture")).toBeDefined();
    warn.mockRestore();
  });

  it("is checked anew before a decode, and a large one has to fit beside the reserve", async () => {
    await database(50);
    const allocation = await guard.admit("bulk", "database", 1);
    const room = ({ bytes }: { bytes: number; large: boolean }) => allocation!.resize(bytes);
    await expect(room({ bytes: 16_000_000, large: true })).resolves.toBeUndefined();
    await expect(room({ bytes: 41 * GB, large: true })).rejects.toThrow(NoRoom);
    // It filled up while the payload waited for its turn.
    rooms = { database: { free: 9 * GB, reserve: 10 * GB } };
    clock = 60_000;
    await expect(room({ bytes: 16_000_000, large: true })).rejects.toThrow("full on room");
    await expect(room({ bytes: 1, large: false })).rejects.toThrow("full on room");
    await allocation!.release();
    await expect(guard.admit("events", "database", 1)).resolves.toBeDefined();
  });
});

it("aborts every request of a fan-out if a streaming storage recheck fails", async () => {
  const send = vi.fn(async () => new Response("payload"));
  const budget = acquisitionBudget(
    { requests: 2, bytes: 100, deadlineSec: 30 },
    undefined,
    async () => {
      throw new NoRoom("no_room", "storage full");
    },
  );
  const metered = budget.metered(send);
  try {
    await expect((await metered("https://example.invalid")).text()).rejects.toThrow(NoRoom);
    await expect(metered("https://example.invalid")).rejects.toThrow(NoRoom);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    budget.close();
  }
});

describe("a raw file", () => {
  it("bounds each simultaneous capture and drops a failed sink without losing the digest", async () => {
    rooms = { raw: { free: 8 * GB, reserve: GB } };
    await guard.look();
    const body = Buffer.alloc(512 * 1024, 17);
    const indexed: string[] = [];
    let backing = 0,
      queued = 0,
      peak = 0;
    const guarded = guardedArchive(
      {
        capture: async () => {},
        writer: async (meta) => ({
          async write(chunk) {
            backing = Math.max(backing, chunk.buffer.byteLength);
            queued += chunk.length;
            peak = Math.max(peak, queued);
            await new Promise<void>((done) => setImmediate(done));
            queued -= chunk.length;
            if (meta.tier === "reference") throw new Error("capture withdrawn");
          },
          async commit() {
            indexed.push(meta.tier);
            return { created: true, storageKey: "key", bytesStored: 1 };
          },
          async abort() {},
        }),
        async finish(_meta, writer, digest) {
          if (digest) await writer.commit(digest.sha256);
          else await writer.abort();
        },
      },
      guard,
    );
    await Promise.all(
      (["reference", "observation"] as const).map(async (tier) => {
        const tee = await archivingTee(guarded, {
          sourceId: "nl-ndw-flow",
          tier,
          fetchedAt: new Date(),
          fetchId: 1,
        })(tier);
        const result = await throughTee(
          tee,
          async () => Readable.from([body]),
          async (chunks) => {
            let bytes = 0;
            for await (const chunk of chunks) bytes += chunk.length;
            return bytes;
          },
        );
        expect(result).toEqual({ result: body.length, payload: digestPayload(tier, body) });
      }),
    );
    expect(peak).toBeLessThanOrEqual(2 * 65536);
    expect(backing).toBeLessThanOrEqual(65536);
    expect(queued).toBe(0);
    expect(indexed).toEqual(["observation"]);
    await guard.look();
    expect(guard.captureRoom()).toBe(6 * GB);
  });
  it("shares the archive volume while capturing and releases even a failed write", async () => {
    const volume = { free: 300_000, reserve: 100_000, volume: "same-device" };
    rooms = { raw: volume, archive: volume };
    await guard.look();
    const capture = vi.fn(async () => {
      await expect(guard.admit("export", "archive", 170_000)).rejects.toThrow(NoRoom);
      throw new Error("failed capture");
    });
    const guarded = guardedArchive({ capture } as never, guard);
    await expect(guarded.capture({} as never, Buffer.alloc(32_000), {} as never)).rejects.toThrow(
      "failed capture",
    );
    expect(capture).toHaveBeenCalledOnce();
    await guard.look();
    expect(guard.places().map(({ free }) => free)).toEqual([300_000, 300_000]);
  });
  it("is dropped in the middle of its stream, and the poll goes on", async () => {
    rooms = { raw: { free: 2_004_296, reserve: 1_000_000 } };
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
    for (const size of [60, 60, 60]) await writer?.write(Buffer.alloc(size));
    expect(written).toEqual([60]);
    await guarded.finish({} as never, writer!, { sha256: "x" } as never);
    expect(finished).toEqual([undefined]);
    // While it stays short, none is begun.
    rooms = { raw: { free: 1_999_999, reserve: 1_000_000 } };
    await guard.look();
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
      held: "no_room",
      error: "held: the database is full on room",
    });
    const text = await metrics.registry.metrics();
    expect(text).toMatch(/feed_poll_total\{[^}]*outcome="held"[^}]*\} 2/);
    expect(text).toContain('openconditions_storage_pressure{place="database"} 2');

    await database(40);
    await job.trigger();
    expect(runSource).toHaveBeenCalledTimes(1);
    expect(job.waitsForRoom).toBe(false);
  });

  it("says so again once it waits for something else", async () => {
    const job = new FeedJob(READINGS, {
      sql: {} as never,
      statusStore: new FeedStatusStore(),
      deps: { sql: {} as never, authority: stubAuthority() } as never,
      held: () => (guard.pressure("database") === "none" ? undefined : guard.holds("bulk")),
      runSource: vi.fn(async () => ({ count: 1, durationMs: 1 })),
    });
    jobs.push(job);
    const reasons = () => vi.mocked(recordUnpolled).mock.calls.map(([, , , { held }]) => held);
    rooms = { database: { free: 15 * GB, reserve: 10 * GB, rollupLagSec: 200_000 } };
    await guard.look();
    await job.trigger();
    await job.trigger();
    expect(reasons()).toEqual(["rollups"]);
    await database(9);
    await job.trigger();
    await job.trigger();
    expect(reasons()).toEqual(["rollups", "no_room"]);
  });

  it("does not fetch again what had no room before it fits", async () => {
    const runSource = vi
      .fn<() => Promise<RunResult>>()
      .mockResolvedValueOnce({
        count: 0,
        durationMs: 1,
        error: "held",
        held: { bytes: 41 * GB, reason: "no_room" },
      })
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

  it("tries again after a day, since its publisher may have sent far more than usual once", async () => {
    const lacking = { count: 0, durationMs: 1, error: "held" };
    const runSource = vi
      .fn<() => Promise<RunResult>>()
      .mockResolvedValueOnce({ ...lacking, held: { bytes: 41 * GB, reason: "no_room" } })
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
    const clock = vi.spyOn(Date, "now");
    const began = Date.now();
    const pollsBy = async (hours: number) => {
      clock.mockReturnValue(began + hours * 3_600_000);
      await job.trigger();
      return runSource.mock.calls.length;
    };
    expect(await pollsBy(0)).toBe(1);
    expect(await pollsBy(23)).toBe(1);
    expect(await pollsBy(25)).toBe(2);
    expect(job.waitsForRoom).toBe(false);
    clock.mockRestore();
  });
});

describe("whoever waits for room", () => {
  const MB = 1e6;
  const database = (free: number) => {
    rooms = { database: { free: free * MB, reserve: 1000 * MB } };
    return guard.look();
  };

  it("is told at every look, and not only when a pressure changes", async () => {
    await database(2200);
    const told: (Hold | undefined)[] = [];
    const stop = guard.onLook(() => void told.push(guard.lacks("database", 1500 * MB)));
    await database(2400);
    await database(2900);
    expect(guard.pressure("database")).toBe("none");
    expect(told).toEqual([expect.objectContaining({ reason: "no_room" }), undefined]);
    stop();
    await database(3000);
    expect(told).toHaveLength(2);
  });
});

describe("the room that is read", () => {
  it("is the database's against its declared size, and a volume's own before its folder is made", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oc-room-"));
    try {
      const sql = (async () => [{ bytes: "150", reserved: "0", lag: null }]) as never;
      const read = (databaseBytes?: number) =>
        roomReader(sql, () => (databaseBytes ? { databaseBytes } : {}), {
          raw: join(dir, "not", "there"),
        })();
      expect((await read(1000)).database).toEqual({ free: 800, reserve: 100 });
      const undeclared = await read();
      expect(undeclared.database).toBeUndefined();
      expect(undeclared.raw?.free).toBeGreaterThan(0);
      expect(undeclared.scratch?.volume).toBe(undeclared.raw?.volume);
      expect(undeclared).not.toHaveProperty("archive");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const away = (async () => {
        throw new Error("away");
      }) as never;
      const unread = await roomReader(away, () => ({ databaseBytes: 1000 }), { raw: dir })();
      expect(unread.database).toBeNull();
      expect(unread.raw?.free).toBeGreaterThan(0);
      warn.mockRestore();
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
