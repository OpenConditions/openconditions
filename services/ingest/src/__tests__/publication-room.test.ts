import { expect, it, vi } from "vitest";
import { readingDigest } from "../acquisition/execution.js";
import { WorkSuperseded } from "../authority/permit.js";
import { spentBy } from "../authority/spent.js";
import { NoRoom, StorageGuard } from "../capacity/guard.js";
import { PollWaits, pollSpace } from "../capacity/poll.js";
import { reservePublication } from "../capacity/publication.js";
import { heardWhole } from "../pipeline/heard.js";
import { publishSituations, writeModel } from "../pipeline/publish.js";
import { repoFeed } from "./helpers/catalog.js";
import { stubPermit } from "./helpers/stub-authority.js";

// Admission reads the daily limits in a transaction before publication.
function admissionSql() {
  const query = async () => [];
  return Object.assign(query, {
    unsafe: () => "",
    begin: (run: (tx: typeof query) => Promise<void>) => run(query),
  }) as never;
}

it("reserves nothing for a poll whose inputs are not there, nor for what its trial waits with", async () => {
  const feed = repoFeed("fr-irve-charging");
  const guard = new StorageGuard(async () => ({}));
  const reserve = vi.spyOn(guard, "admit");
  const row = {
    source_id: feed.id,
    reading: readingDigest(feed),
    role: "primary",
    generation: 1,
    failures: 2,
    retry_at: new Date(Date.now() + 3_600_000),
    unfinished: false,
    running: false,
    measured: false,
    sample: null,
    over_limit: null,
  };
  const asks = async (due: string[], over: Partial<Record<keyof typeof row, unknown>> = {}) => {
    let asked: readonly string[] | undefined;
    const answer = async (query: TemplateStringsArray) =>
      query.join("").includes("storage_qualification") ? [{ ...row, ...over }] : [];
    const sql = Object.assign(answer, { unsafe: () => "" }) as never;
    const missingInput = (names: readonly string[]) => {
      asked = names;
      // Everything is there for the whole poll, and something is not for a part of it.
      return names === due && Object.keys(over).length === 0 ? undefined : "stop here";
    };
    const wait = pollSpace(guard, sql, feed, stubPermit(feed.id), { due, missingInput });
    // What a waiting trial leaves out is missing for its sake.
    await expect(wait).rejects.toThrow(
      Object.keys(over).length === 0 || over.unfinished ? "begins by itself" : "stop here",
    );
    await expect(wait).rejects.toBeInstanceOf(PollWaits);
    return asked;
  };
  // Live status is what the trial needs. The daily files go on without it.
  expect(await asks(["main", "status", "tariffs"])).toEqual(["main", "tariffs"]);
  expect(await asks(["status"])).toBeUndefined();
  // Nobody saw the last one end, so any of its files may be what ended it.
  expect(await asks(["main", "status"], { unfinished: true })).toBeUndefined();
  for (const over of [{ retry_at: null }, { generation: 2 }, { reading: "another reader's" }])
    expect(await asks(["status"], over)).toEqual(["status"]);
  expect(reserve).not.toHaveBeenCalled();
});

it("holds an expanded situation's effects before opening any publication transaction", async () => {
  const feed = repoFeed("fi-digitraffic-events");
  const permit = stubPermit(feed.id);
  const guard = new StorageGuard(async () => ({
    database: { free: 4 * 2 ** 20, reserve: 2 ** 20 },
  }));
  const begin = vi.fn(() => {
    throw new Error("publication began");
  });
  const sql = Object.assign(async () => [], { begin }) as never;
  const space = await pollSpace(guard, admissionSql(), feed, permit);
  try {
    await expect(
      publishSituations(sql, feed, {
        poll: { at: new Date().toISOString(), id: 1, permit, heard: () => heardWhole(feed) },
        situations: [{ id: "road", effects: Array.from({ length: 512 }, (_, id) => ({ id })) }],
        now: new Date().toISOString(),
        whole: true,
        durationMs: 0,
        model: writeModel(),
        rejected: 0,
      }),
    ).rejects.toThrow(NoRoom);
    expect(begin).not.toHaveBeenCalled();
  } finally {
    await space.release();
  }
  await guard.look();
  expect(guard.places()[0]?.free).toBe(4 * 2 ** 20);
});

it("reserves the previous population for a small cancellation without spending a download trial", async () => {
  const feed = repoFeed("fi-digitraffic-events");
  const permit = stubPermit(feed.id);
  const mib = 2 ** 20;
  const guard = new StorageGuard(async () => ({
    database: { free: 256 * mib, reserve: 16 * mib },
  }));
  const sql = (async (query: TemplateStringsArray) =>
    query.join(" ").includes("SELECT last_row_count") ? [{ last_row_count: 20000 }] : []) as never;
  const space = await pollSpace(guard, admissionSql(), feed, permit);
  try {
    await reservePublication(sql, permit, { situations: [{ id: "road", cancelled: true }] });
    expect(guard.lacks("database", 100 * mib)).toBeDefined();
  } finally {
    await space.release();
  }
  await guard.look();
  expect(guard.lacks("database", 100 * mib)).toBeUndefined();
});

it("stops a batch before a lost permit, pressure from concurrent WAL or unexpected expansion can reach SQL", async () => {
  const feed = repoFeed("fi-digitraffic-events");
  const permit = stubPermit(feed.id);
  const guard = new StorageGuard(async () => ({
    database: { free: 4 * 2 ** 20, reserve: 2 ** 20 },
  }));
  const space = await pollSpace(guard, admissionSql(), feed, permit);
  try {
    const spent = spentBy(permit);
    spent.walFrom = "0/1";
    const storage = spent.storage!;
    await storage.prepare(1024, 1024);
    let allowed = true;
    let wal = "0";
    const tx = Object.assign(
      async (query: TemplateStringsArray) => {
        const statement = query.join(" ");
        if (statement.includes("pg_wal_lsn_diff")) return [{ allowed, wal }];
        if (statement.includes("SELECT capacity"))
          return [
            {
              capacity: { databaseBytes: 4 * 2 ** 20, reserveBytes: 2 ** 20, maintenanceBytes: 1 },
            },
          ];
        if (statement.includes("pg_database_size"))
          return [{ bytes: 0, reserved: 589824, lag: null }];
        return [];
      },
      { unsafe: () => "" },
    ) as never;
    await storage.hold(tx, 512);
    allowed = false;
    await expect(storage.hold(tx, 512)).rejects.toThrow(WorkSuperseded);
    allowed = true;
    wal = String(4 * 2 ** 20);
    await expect(storage.hold(tx, 512)).rejects.toThrow(NoRoom);
    wal = "0";
    await expect(storage.hold(tx, 512 * 1024)).rejects.toThrow(NoRoom);
  } finally {
    await space.release();
  }
});
