import { expect, it, vi } from "vitest";
import { executionDigest, scheduleKey } from "../acquisition/execution.js";
import { WorkSuperseded } from "../authority/permit.js";
import { spentBy } from "../authority/spent.js";
import { NoRoom, StorageGuard } from "../capacity/guard.js";
import { pollSpace, QualificationHeld } from "../capacity/poll.js";
import { reservePublication } from "../capacity/publication.js";
import { slotOf } from "../domains.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { publishSituations, writeModel } from "../pipeline/publish.js";
import { waitingForInput } from "../pipeline/run-fetch.js";
import { createRoleState } from "../pipeline/run-types.js";
import { repoFeed } from "./helpers/catalog.js";
import { stubPermit } from "./helpers/stub-authority.js";

// Admission reads the daily limits in a transaction before publication.
function admissionSql() {
  const query = async () => [];
  return Object.assign(query, {
    begin: (run: (tx: typeof query) => Promise<void>) => run(query),
  }) as never;
}

it("waits for absent optional inputs only when the scheduled poll must qualify", async () => {
  const feed = repoFeed("fr-irve-charging");
  const roles = createRoleState();
  const due = ["main", "status"];
  const missing = (trial: boolean) => waitingForInput(feed, slotOf(feed), roles, due, 0, trial);
  expect(missing(false)).toBeUndefined();
  expect(missing(true)).toMatch(/tariffs: no retained answer/);
  const guard = new StorageGuard(async () => ({}));
  const reserve = vi.spyOn(guard, "admit");
  const check = (trial: boolean) => {
    const reason = missing(trial);
    if (reason) throw new Error(reason);
  };
  await expect(pollSpace(guard, admissionSql(), feed, stubPermit(feed.id), check)).rejects.toThrow(
    /tariffs: no retained answer/,
  );
  expect(reserve).not.toHaveBeenCalled();
  roles.payloads["tariffs"] = [];
  expect(missing(true)).toBeUndefined();
});

it("keeps a failed trial spent after a schedule-only edit", async () => {
  const feed = repoFeed("fr-irve-charging");
  const edited = withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status: 900 } });
  const guard = new StorageGuard(async () => ({}));
  const sql = (async () => [
    {
      source_id: feed.id,
      execution: executionDigest(feed),
      schedule: scheduleKey(feed),
      role: "primary",
      generation: 1,
      epoch: 0,
      state: "failed",
      sample: null,
    },
  ]) as never;
  await expect(pollSpace(guard, sql, edited, stubPermit(feed.id))).rejects.toThrow(
    QualificationHeld,
  );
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
        poll: { at: new Date().toISOString(), id: 1, permit },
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
