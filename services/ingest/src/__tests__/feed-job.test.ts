import type { CatalogFeed } from "@openconditions/ingest-framework";
import { createFetchState } from "@openconditions/ingest-framework";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAs, readBy, readerOf } from "../acquisition/execution.js";
import { permitAcquisition } from "../acquisition/permit.js";
import { FeedJob } from "../feed-job.js";
import { FeedStatusStore } from "../feed-status.js";
import type { RunDeps, RunResult } from "../pipeline/run.js";
import { repoFeed } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../pipeline/source-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pipeline/source-status.js")>()),
  recordUnpolled: vi.fn(async () => {}),
}));

/** A poll as the job started it, which ends when the test says. */
interface Poll {
  feed: CatalogFeed;
  deps: RunDeps;
  end: (result?: Partial<RunResult>) => Promise<void>;
}

let polls: Poll[];
let jobs: FeedJob[];
beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z") });
  polls = [];
  jobs = [];
});
afterEach(() => {
  for (const job of jobs) job.stop();
  vi.useRealTimers();
});

const IRVE = repoFeed("fr-irve-charging");
/** The feed with its states asked every `sec` seconds, read by the importer `importer`. */
const irve = (sec: number, importer = "irve 1", over: Partial<CatalogFeed> = {}) => {
  const { status, ...rest } = IRVE.endpoints;
  return permitAcquisition(
    readBy(
      {
        ...IRVE,
        ...over,
        cadenceSec: sec,
        endpoints: { ...rest, status: { ...status!, cadenceSec: sec }, ...over.endpoints },
      },
      importer,
    ),
  );
};

function jobOf(feed: ReturnType<typeof irve>, memory?: ReturnType<FeedJob["retire"]>): FeedJob {
  const job = new FeedJob(
    feed,
    {
      sql: {} as never,
      statusStore: new FeedStatusStore(),
      deps: {
        sql: {} as never,
        authority: stubAuthority(),
        fetch: fetch,
        now: () => new Date().toISOString(),
        fetchState: createFetchState(),
      },
      env: {},
      runSource: (polled, deps) =>
        new Promise<RunResult>((resolve) => {
          polls.push({
            feed: polled,
            deps,
            end: async (result = {}) => {
              resolve({ count: 0, durationMs: 1, ...result });
              await vi.advanceTimersByTimeAsync(0);
            },
          });
        }),
    },
    memory,
  );
  jobs.push(job);
  return job;
}

/** Gives the feed's memory what a full poll leaves: every payload, and the index of its decode. */
function remember({ feed, deps }: Poll): void {
  const roles = deps.roles!;
  for (const role of Object.keys(IRVE.endpoints)) {
    roles.payloads[role] = [{ data: Buffer.from(role), gzipped: false, bytes: role.length }];
    roles.lastFetchedAt[role] = Date.now();
  }
  const reader = readerOf(feed, "irve 1");
  roles.statusIndex = { digest: "index", data: Buffer.from("index"), importer: "irve 1", reader };
}

/** Whether the index a poll starts with may be read through for the feed it polls. */
const readsIndex = ({ feed, deps }: Poll) =>
  deps.roles!.statusIndex?.reader === readerOf(feed, "irve 1");

describe("a feed whose interval changes", () => {
  it("keeps the poll under way, its memory and a single timer", async () => {
    const job = jobOf(irve(600));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(polls).toHaveLength(1);
    remember(polls[0]!);
    job.adopt(irve(900));
    expect(polls[0]!.deps.retired?.aborted).toBe(false);
    expect(polls[0]!.feed.cadenceSec).toBe(600);
    await polls[0]!.end();

    const first = polls.length;
    await vi.advanceTimersByTimeAsync(3_600_000);
    // Four polls an hour, and none by the timer it had before.
    for (const poll of polls.slice(first)) await poll.end();
    expect(polls.length - first).toBe(1);
    await vi.advanceTimersByTimeAsync(900_000);
    const [next] = polls.slice(-1);
    expect(next!.feed.cadenceSec).toBe(900);
    expect(next!.deps.roles).toBe(polls[0]!.deps.roles);
    expect(readsIndex(next!)).toBe(true);
  });

  it("is not polled twice where both timers would have ticked", async () => {
    const job = jobOf(irve(600));
    for (let minute = 0; minute < 60; minute++) {
      job.adopt(irve(minute % 2 === 0 ? 900 : 600));
      await vi.advanceTimersByTimeAsync(60_000);
      for (const poll of polls) await poll.end();
    }
    const at = job.nextRuns(20).map((date) => date.getTime());
    expect(new Set(at).size).toBe(at.length);
    expect(polls.length).toBeLessThanOrEqual(6);
  });
});

describe("a feed whose importer is replaced", () => {
  it("ends its poll, keeps what was fetched and has all of it read again", async () => {
    const job = jobOf(irve(600));
    await vi.advanceTimersByTimeAsync(600_000);
    remember(polls[0]!);
    job.adopt(irve(600, "irve 2"));
    expect(polls[0]!.deps.retired?.aborted).toBe(true);
    await polls[0]!.end({ superseded: true });
    await vi.advanceTimersByTimeAsync(600_000);
    const { roles, retired } = polls[1]!.deps;
    expect(retired?.aborted).toBe(false);
    expect(Object.keys(roles!.payloads).sort()).toEqual(["main", "status", "tariffs"]);
    expect(roles!.lastFetchedAt["main"]).toBeGreaterThan(0);
    expect(readsIndex(polls[1]!)).toBe(false);
  });

  it("goes on as it was when it comes back to the reader it had before any poll", async () => {
    const job = jobOf(irve(600));
    await vi.advanceTimersByTimeAsync(600_000);
    remember(polls[0]!);
    job.adopt(irve(600, "irve 2"));
    job.adopt(irve(600, "irve 1"));
    // Work from before is over for good; what it had read still stands.
    expect(polls[0]!.deps.retired?.aborted).toBe(true);
    await polls[0]!.end({ superseded: true });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(readsIndex(polls[1]!)).toBe(true);
  });

  it("starts nothing beside a poll that has not ended yet", async () => {
    const job = jobOf(irve(600));
    await vi.advanceTimersByTimeAsync(600_000);
    job.adopt(irve(600, "irve 2"));
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(polls).toHaveLength(1);
    await polls[0]!.end({ superseded: true });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(polls).toHaveLength(2);
  });
});

it("a catalogue label edit leaves an active poll, its accepted index and its timer alone", async () => {
  const job = jobOf(irve(600));
  await vi.advanceTimersByTimeAsync(600_000);
  remember(polls[0]!);
  job.adopt(
    irve(600, "irve 1", {
      name: "Corrected IRVE",
      terms: { ...IRVE.terms, reviewedAt: "2027-01-01" },
    }),
  );
  expect(polls[0]!.deps.retired?.aborted).toBe(false);
  await polls[0]!.end();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(polls).toHaveLength(2);
  expect(polls[1]!.feed.name).toBe("Corrected IRVE");
  expect(readsIndex(polls[1]!)).toBe(true);
});

it("drops the changed endpoint and its derived index, keeping independent answers", async () => {
  const job = jobOf(irve(600));
  await vi.advanceTimersByTimeAsync(600_000);
  remember(polls[0]!);
  const main = { ...IRVE.endpoints["main"]!, url: "https://elsewhere.example/base.csv" };
  job.adopt(irve(600, "irve 1", { endpoints: { main } }));
  await polls[0]!.end({ superseded: true });
  await vi.advanceTimersByTimeAsync(600_000);
  const roles = polls[1]!.deps.roles!;
  expect(Object.keys(roles.payloads).sort()).toEqual(["status", "tariffs"]);
  expect(Object.keys(roles.lastFetchedAt).sort()).toEqual(["status", "tariffs"]);
  expect(roles.statusIndex).toBeUndefined();
});

it("a paused feed goes on from what it knew", async () => {
  const job = jobOf(irve(600));
  await vi.advanceTimersByTimeAsync(600_000);
  remember(polls[0]!);
  const memory = job.retire("was paused");
  expect(polls[0]!.deps.retired?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(polls).toHaveLength(1);
  jobOf(irve(600), memory);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(readsIndex(polls[1]!)).toBe(true);
});

it("what was made of an answer is another reader's once the artifact, the account or the selection is another", () => {
  const feed = irve(600);
  const reader = readerOf(feed, "a");
  // IRVE's reader is not told the interval, so what it read stands however often it is asked.
  expect(readerOf(irve(900), "a")).toBe(reader);
  for (const other of [
    readerOf(feed, "b"),
    readerOf(irve(600, "irve 2"), "a"),
    readerOf(readAs(feed, { irve: 1 }), "a"),
    readerOf({ ...feed, outputs: ["speeds"] }, "a"),
  ]) {
    expect(other).not.toBe(reader);
  }
});
