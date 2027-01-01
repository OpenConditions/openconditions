import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { describe, expect, it } from "vitest";
import { estimateCapacity } from "../capacity/estimate.js";
import { laneLayout } from "../importers/lanes.js";
import { atOneInterval, type FeedSettings, withSettings } from "../instance/configuration.js";
import { createRoleState, dataRoles, pollTickSec } from "../pipeline/run.js";
import {
  acceptedAnswer,
  acceptedRoles,
  returnToAccepted,
  rolesDue,
  statingRoles,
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
    const measured = { feeds: new Map(), rows: {}, databaseBytes: 0 };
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
    const roles = statingRoles(feed);
    expect([feed.id, roles.length > 0]).toEqual([feed.id, true]);
    // At the feed's own interval at least one of them is due, so a poll can confirm something.
    const quickest = Math.min(...roles.map((role) => feed.endpoints[role]!.cadenceSec));
    expect([feed.id, quickest * 1000 <= 2 * feed.freshnessWindowSec * 1000 || quickest]).toEqual([
      feed.id,
      true,
    ]);
  }
});
