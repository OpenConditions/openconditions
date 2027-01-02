import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CatalogFeed, createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { describe, expect, it } from "vitest";
import { readAs, requestDigest, requestKeys } from "../acquisition/execution.js";
import { estimateCapacity } from "../capacity/estimate.js";
import { laneLayout } from "../importers/lanes.js";
import { atOneInterval, type FeedSettings, withSettings } from "../instance/configuration.js";
import { loadAcquisitionCache, saveAcquisitionCache } from "../pipeline/acquisition-cache.js";
import { discardReplaced, lastRequests } from "../pipeline/poll-schedule.js";
import { confirmingRoles } from "../pipeline/roles.js";
import { createRoleState, dataRoles, pollTickSec } from "../pipeline/run.js";
import {
  acceptedAnswer,
  acceptedRoles,
  lostAnswerSec,
  nextRequests,
  returnToAccepted,
  rolesDue,
} from "../pipeline/run-types.js";
import { REPO_CATALOG } from "./helpers/catalog.js";

/** No setting of an operator has an endpoint asked sooner than its publisher allows. */

const DEFAULTS: FeedSettings = { role: "primary", paused: false, cadence: {}, options: {} };
const bulk = [...REPO_CATALOG.feeds, ...REPO_CATALOG.discovered].filter(
  ({ accessMode }) => accessMode !== "on_demand",
);
const several = bulk.filter(
  (feed) => new Set(dataRoles(feed).map((role) => feed.endpoints[role]?.cadenceSec)).size > 1,
);
const T0 = Date.parse("2027-01-01T00:00:00Z");

it("keeps the completeness of the accepted answer across a failed replacement and a restart", () => {
  const roles = createRoleState();
  roles.payloads = { base: [], status: [] };
  roles.incomplete = { base: "an earlier page was missing" };
  for (const role of ["base", "status"]) {
    roles.unaccepted[role] = {
      before: acceptedAnswer(roles, role),
      failures: 1,
      accept: () => {},
    };
  }
  roles.incomplete = { status: "the failed replacement was partial" };
  const saved = acceptedRoles(roles);
  expect(saved.incomplete).toEqual({ base: "an earlier page was missing" });
  expect(roles.incomplete).toEqual({ status: "the failed replacement was partial" });
  for (const role of ["base", "status"]) returnToAccepted(roles, role);
  expect(roles.incomplete).toEqual(saved.incomplete);
});

/** The seconds between two requests for each role, at the least, over two of its longest intervals. */
function intervals(feed: CatalogFeed): Map<string, number> {
  const roles = createRoleState();
  const least = new Map<string, number>();
  const tickMs = pollTickSec(feed.cadenceSec) * 1000;
  const longest = Math.max(...dataRoles(feed).map((role) => feed.endpoints[role]!.cadenceSec));
  const ticks = Math.min(20_000, (2.5 * longest * 1000) / tickMs);
  for (let i = 0; i <= ticks; i++) {
    const now = T0 + i * tickMs;
    for (const role of rolesDue(feed, roles, now)) {
      const last = roles.lastFetchedAt[role];
      if (last !== undefined) {
        const gap = (now - last) / 1000;
        least.set(role, Math.min(gap, least.get(role) ?? Number.POSITIVE_INFINITY));
      }
      roles.lastFetchedAt[role] = now;
    }
  }
  return least;
}

describe("the interval of each endpoint", () => {
  it("is kept with every setting, by every feed that has several", () => {
    expect(several.length).toBeGreaterThan(20);
    for (const feed of several) {
      const quick = dataRoles(feed).find(
        (role) => feed.endpoints[role]!.cadenceSec === feed.cadenceSec,
      )!;
      // An interval that none of the others is a multiple of has every tick beside them.
      const odd = { [quick]: feed.cadenceSec + 60 };
      for (const settings of [{}, { options: { keepRaw: false as const } }, { cadence: odd }]) {
        for (const [role, sec] of intervals(withSettings(feed, { ...DEFAULTS, ...settings }))) {
          const { cadenceSec } = feed.endpoints[role]!;
          expect([feed.id, role, sec >= cadenceSec || sec]).toEqual([feed.id, role, true]);
        }
      }
    }
  });

  it("is the longest of all where nothing may be kept, so that none has to be asked too soon", () => {
    for (const feed of several) {
      const strict = atOneInterval({ ...feed, rawRetention: "none" });
      const longest = Math.max(...dataRoles(feed).map((role) => feed.endpoints[role]!.cadenceSec));
      expect(strict.cadenceSec).toBe(longest);
      for (const [role, sec] of intervals(strict)) {
        expect(sec).toBeGreaterThanOrEqual(feed.endpoints[role]!.cadenceSec / 2);
      }
      // Even where its definition came another way, it asks for all of it or for none.
      const due = rolesDue({ ...feed, rawRetention: "none" }, createRoleState(), T0);
      expect(due).toEqual(dataRoles(feed));
      const roles = createRoleState();
      for (const role of due) roles.lastFetchedAt[role] = T0;
      const soon = T0 + feed.cadenceSec * 1000;
      expect(rolesDue({ ...feed, rawRetention: "none" }, roles, soon)).toEqual([]);
    }
  });

  it("is what a preview prices, whether or not raw files are kept", () => {
    const ctx = {
      registry: productionRegistry(),
      lanes: laneLayout(4096),
      capacity: {},
      hourlyDays: 30,
    };
    const measured = {
      feeds: new Map(),
      rows: {},
      history: { sample: 0, hour: 0 },
      databaseBytes: 0,
    };
    const requests = (feed: CatalogFeed) =>
      estimateCapacity([feed], new Map(), measured, ctx).feeds[0]!.requestsPerDay.low;
    for (const feed of several) {
      const bare = withSettings(feed, { ...DEFAULTS, options: { keepRaw: false } });
      expect(requests(bare)).toBe(requests(feed));
      expect(requests(atOneInterval({ ...feed, rawRetention: "none" }))).toBeLessThan(
        requests(feed),
      );
    }
  });

  it("starts again from now where the clock was ahead when an endpoint was asked", () => {
    const feed = several[0]!;
    const roles = createRoleState();
    for (const role of dataRoles(feed)) roles.lastFetchedAt[role] = T0 + 365 * 86_400_000;
    expect(rolesDue(feed, roles, T0)).toEqual([]);
    const later = T0 + 31 * 86_400_000;
    expect(rolesDue(feed, roles, later)).toEqual(dataRoles(feed));
  });
});

it("every feed has a role that says how things stand", () => {
  for (const feed of bulk) {
    const roles = confirmingRoles(feed);
    expect([feed.id, roles.length > 0]).toEqual([feed.id, true]);
    // At the feed's own interval at least one of them is due, so a poll can confirm something.
    const quickest = Math.min(...roles.map((role) => feed.endpoints[role]!.cadenceSec));
    expect([feed.id, quickest * 1000 <= 2 * feed.freshnessWindowSec * 1000 || quickest]).toEqual([
      feed.id,
      true,
    ]);
  }
});

describe("polls after losing the process's answers", () => {
  it("restores the accepted revision and validator after a rate and presentation edit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acquisition-"));
    try {
      const path = join(dir, "answers");
      const feed = bulk.find((f) => f.id === "fr-irve-charging")!;
      const roles = createRoleState();
      roles.payloads.main = [];
      roles.lastFetchedAt.main = T0;
      roles.acceptedRevision.main = 7;
      const state = createFetchState();
      const url = `${feed.id}#main\0${feed.endpoints["main"]!.url}`;
      state.conditional.set(url, { etag: '"kept"' });
      await saveAcquisitionCache(path, requestDigest(feed), acceptedRoles(roles), state);
      const revised = withSettings(
        { ...feed, name: "Corrected", terms: { ...feed.terms, reviewedAt: "2027-01-01" } },
        { ...DEFAULTS, options: { perMinute: 1 } },
      );
      const cache = await loadAcquisitionCache(path, requestDigest(revised));
      if (!cache) throw new Error("expected reusable answers");
      discardReplaced(revised, cache.roles, { main: 7 }, cache.state);
      expect(cache.roles.lastFetchedAt.main).toBe(T0);
      expect(cache.state.conditional.get(url)?.etag).toBe('"kept"');
      discardReplaced(revised, cache.roles, { main: 8 }, cache.state);
      expect(cache.roles.lastFetchedAt.main).toBeUndefined();
      expect(cache.state.conditional.has(url)).toBe(false);
      const other = readAs(revised, { publisher: 2 });
      expect(await loadAcquisitionCache(path, requestDigest(other))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes a new reservation from a published answer even at identical start times", async () => {
    const feed = bulk.find((f) => f.id === "fr-irve-charging")!;
    const now = new Date(T0 + 1);
    const keys = requestKeys(feed);
    const { requested, accepted, unanswered } = await lastRequests(
      (async () => [
        {
          role: "main",
          request: keys["main"],
          requested_at: now,
          answer_attempt: "8",
          failures: 0,
        },
        {
          role: "tariffs",
          request: keys["tariffs"],
          requested_at: now,
          answer_attempt: "7",
          failures: 2,
        },
        {
          role: "status",
          request: keys["status"],
          requested_at: now,
          answer_attempt: null,
          failures: 1,
        },
      ]) as never,
      feed,
      now.toISOString(),
    );
    expect(requested).toEqual({ main: T0 + 1, tariffs: T0 + 1, status: T0 + 1 });
    expect(accepted).toEqual({ main: 8, tariffs: 7 });
    expect(unanswered).toEqual({ tariffs: 2, status: 1 });
    const roles = createRoleState();
    roles.payloads = { main: [], tariffs: [] };
    roles.lastFetchedAt = { main: T0, tariffs: T0 };
    roles.acceptedRevision = { main: 7, tariffs: 7 };
    roles.statusIndexWhole = true;
    const state = createFetchState();
    for (const role of ["main", "tariffs"])
      state.conditional.set(`${feed.id}#${role}\0url`, { etag: '"old"' });
    discardReplaced(feed, roles, accepted, state);
    expect(roles.payloads).toEqual({ tariffs: [] });
    expect(roles.lastFetchedAt).toEqual({ tariffs: T0 });
    expect(roles.acceptedRevision).toEqual({ main: 8, tariffs: 7 });
    expect([...state.conditional.keys()]).toEqual([`${feed.id}#tariffs\0url`]);
    expect(roles.statusIndexWhole).toBeUndefined();
    roles.payloads.main = [];
    roles.unaccepted.main = { before: undefined, failures: 1, accept: () => {} };
    discardReplaced(feed, roles, accepted, state);
    expect(roles.unaccepted.main?.failures).toBe(1);
  });

  it.each([
    ["ca-bc-drivebc-cameras", 1800, [], 3600],
    // Its states stand for 40 minutes, and the warnings' readings for half an hour.
    ["fr-irve-charging", 600, ["status"], 1200],
    ["eu-meteoalarm-alerts", 120, ["alerts"], 900],
  ] as const)("asks %s in time for what was lost, and not sooner", (id, tick, live, lost) => {
    const feed = bulk.find((f) => f.id === id)!;
    const asked = Object.fromEntries(dataRoles(feed).map((role) => [role, T0]));
    const roles = createRoleState();
    const due = (seconds: number) =>
      rolesDue(feed, roles, T0 + seconds * 1000, undefined, { requested: asked });
    expect(due(tick)).toEqual(live);
    expect(due(lost - 60)).toEqual(live);
    expect(due(lost)).toEqual(dataRoles(feed));
    // Nothing of it counts as an answer.
    expect(roles.lastFetchedAt).toEqual({});
    // One that this process was answered keeps its own interval.
    for (const role of dataRoles(feed)) roles.lastFetchedAt[role] = T0;
    const slow = dataRoles(feed).filter((role) => feed.endpoints[role]!.cadenceSec > 3600);
    expect(slow.length).toBeGreaterThan(0);
    expect(due(3600).filter((role) => slow.includes(role))).toEqual([]);
  });

  it("waits for a lost answer from a quarter of an hour to an hour, and never beyond the endpoint's own interval", () => {
    for (const feed of bulk) {
      const asked = Object.fromEntries(dataRoles(feed).map((role) => [role, T0]));
      const next = nextRequests(feed, createRoleState(), { requested: asked });
      const lost = lostAnswerSec(feed);
      expect(lost, feed.id).toBeGreaterThanOrEqual(900);
      expect(lost, feed.id).toBeLessThanOrEqual(3600);
      for (const role of dataRoles(feed)) {
        const wait = (next[role]! - T0) / 1000;
        expect(wait, `${feed.id} ${role}`).toBe(Math.min(feed.endpoints[role]!.cadenceSec, lost));
      }
      // A daily limit that is used up wins over both.
      const midnight = T0 + 86_400_000;
      const spent = { requested: asked, spentUntil: midnight };
      const later = Object.values(nextRequests(feed, createRoleState(), spent));
      expect(new Set(later), feed.id).toEqual(new Set([midnight]));
    }
  });

  it("asks again soon after a request nothing was accepted from, and later each time, up to an hour", () => {
    for (const feed of bulk) {
      const requested = Object.fromEntries(dataRoles(feed).map((role) => [role, T0]));
      const roles = createRoleState();
      // An older answer that is still in use makes no difference.
      for (const role of dataRoles(feed)) roles.lastFetchedAt[role] = T0 - 1000;
      const waits = (failures: number, known = roles) => {
        const unanswered = Object.fromEntries(dataRoles(feed).map((role) => [role, failures]));
        const next = nextRequests(feed, known, { requested, unanswered });
        return dataRoles(feed).map((role) => (next[role]! - T0) / 1000);
      };
      const intervals = dataRoles(feed).map((role) => feed.endpoints[role]!.cadenceSec);
      const tick = pollTickSec(feed.cadenceSec);
      for (const [failures, delay] of [
        [1, tick],
        [2, tick * 2],
        [3, tick * 4],
        [40, 3600],
      ] as const) {
        const most = intervals.map((sec) => Math.min(sec, delay, 3600));
        expect(waits(failures), `${feed.id} ${failures}`).toEqual(most);
        expect(waits(failures, createRoleState()), `${feed.id} ${failures}`).toEqual(most);
      }
      expect(waits(0), feed.id).toEqual(intervals);
    }
  });

  it("uses the current intervals for compatible requests and waits for every role where retention is forbidden", () => {
    const feed = bulk.find((f) => f.id === "fr-irve-charging")!;
    const asked = { main: T0, status: T0, tariffs: T0 };
    const after = withSettings(feed, { ...DEFAULTS, cadence: { main: 2 * 86400 } });
    const roles = createRoleState();
    Object.assign(roles.lastFetchedAt, { main: T0, tariffs: T0, status: T0 + 86400_000 });
    const due = (of: CatalogFeed, known: typeof roles, now: number) =>
      rolesDue(of, known, now, undefined, { requested: asked });
    expect(due(after, roles, T0 + 86400_000)).toEqual(["tariffs"]);
    const strict = { ...after, rawRetention: "none" as const };
    const cold = createRoleState();
    expect(due(strict, cold, T0 + 600_000)).toEqual([]);
    expect(due(strict, cold, T0 + 3600_000)).toEqual(dataRoles(feed));
  });
});
