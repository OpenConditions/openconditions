import { describe, expect, it } from "vitest";
import { cappedEvidence } from "../contract/evidence.js";
import { Evidence } from "../contract/messages.js";
import {
  backoffSec,
  canBegin,
  canLand,
  grantClock,
  nextCheck,
  OVERHEADS,
  QUIET_CHECK_SEC,
  shownUntil,
  worstDelaySec,
} from "../receive/schedule.js";

const NOW = Date.parse("2026-10-01T10:00:00.000Z");
const sec = (n: number) => NOW + n * 1000;

/**
 * A deterministic model of the longest delay, with assumed round trips. It
 * rules schedules out. It is no measurement, and passing it does not pass the
 * latency gate on retiring the push.
 */
describe("the latency model of a source polled every 120 s whose records stand 180 s", () => {
  const margin = 180 - 120;

  it.each([0, 1, 4])("counts the cadence from dispatch when a poll takes %i s", (duration) => {
    const clock = grantClock({
      poll_started_at: new Date(NOW),
      polled_at: new Date(sec(duration)),
      cadence_sec: 120,
      deadline_at: new Date(sec(180)),
      confirmation_until: new Date(sec(3600 + duration)),
      expires_at: new Date(sec(86_400)),
      boundary_at: null,
    });
    expect(clock.polledAt).toBe(sec(duration));
    expect(nextCheck(clock, sec(7))).toMatchObject({ at: sec(123), keepsDeadline: true });
    expect(nextCheck(clock, sec(127))).toMatchObject({ at: sec(135), keepsDeadline: true });
    expect(nextCheck(clock, sec(128)).keepsDeadline).toBe(false);
    expect(nextCheck({ ...clock, deadline: sec(145) }, sec(7)).keepsDeadline).toBe(false);
  });

  it("keeps the first accepted attempt's two clocks together when a walk spans polls", () => {
    const iso = (n: number) => new Date(sec(n)).toISOString();
    const first = Evidence.parse({
      pollStartedAt: iso(0),
      polledAt: iso(4),
      cadenceSec: 120,
      readingsUntil: iso(1804),
      offersUntil: iso(3604),
      recordsUntil: iso(3604),
    });
    const later = { ...first, pollStartedAt: iso(120), polledAt: iso(121), recordsUntil: iso(450) };
    expect(cappedEvidence(first, later)).toMatchObject({
      pollStartedAt: iso(0),
      polledAt: iso(4),
      recordsUntil: iso(450),
    });
  });

  it.each([
    ["a check every 30 s", 30, OVERHEADS, -42],
    ["a check every 10 s", 10, OVERHEADS, -2],
    ["a check every 10 s behind a whole transfer", 10, { ...OVERHEADS, waitingPages: 456 }, -914],
    ["a check every 10 s over a slow line", 10, { ...OVERHEADS, roundTripSec: 4 }, -9],
  ])("leaves %s", (_what, slot, overheads, left) => {
    expect(margin - worstDelaySec(slot, overheads)).toBeCloseTo(left, 6);
  });

  it("schedules such a source just after its next poll, then often enough to lose an answer", () => {
    const clock = { polledAt: NOW, cadenceSec: 120, deadline: sec(180), boundary: null };
    const first = nextCheck(clock, sec(5));
    expect(first.at).toBe(sec(123));
    expect(first).toMatchObject({ keepsDeadline: true });
    expect(first.slotSec).toBe(8);
    // The poll commits just after the check. Even its latest response
    // (two seconds of jitter and a two-second round trip) leaves one retry.
    for (const elapsed of [123, 125, 127]) {
      const retry = nextCheck(clock, sec(elapsed));
      expect(retry).toMatchObject({ at: sec(elapsed + 8), keepsDeadline: true });
      // Lost answer, retry wait, timer tick, check, preemption, page, service and skew.
      expect(retry.at + retry.jitterSec * 1000 + 44_000).toBeLessThan(sec(180));
    }
    expect(nextCheck(clock, sec(128)).keepsDeadline).toBe(false);
    expect(nextCheck(clock, sec(130))).toMatchObject({ at: sec(138), keepsDeadline: false });
  });

  it("says when a deadline cannot be kept, and still never asks more than every 8 s", () => {
    const tight = { polledAt: NOW, cadenceSec: 120, deadline: sec(150), boundary: null };
    expect(nextCheck(tight, sec(121))).toMatchObject({ slotSec: 8, keepsDeadline: false });
    expect(nextCheck(tight, sec(121)).at).toBe(sec(129));
  });
});

describe("the next check", () => {
  it("of a source polled once a day comes within minutes, for the denial that may be waiting", () => {
    const daily = { polledAt: NOW, cadenceSec: 86_400, deadline: null, boundary: null };
    expect(nextCheck(daily, sec(1)).at).toBe(sec(1 + QUIET_CHECK_SEC));
    // With a lost answer and its repeats it is still known within the five minutes the guides name.
    expect(300 - QUIET_CHECK_SEC).toBeGreaterThanOrEqual(2 + 4 + 8 + 16);
  });

  it("comes when what was read changes by itself", () => {
    const clock = { polledAt: NOW, cadenceSec: 600, deadline: null, boundary: sec(45) };
    expect(nextCheck(clock, sec(1)).at).toBe(sec(45));
  });

  it("of a source nobody polls does not wait for a poll", () => {
    const crowd = { polledAt: null, cadenceSec: 0, deadline: null, boundary: null };
    expect(nextCheck(crowd, NOW).at).toBe(sec(60));
  });
});

it("a failing peer is left alone twice as long each time, up to ten minutes", () => {
  expect([1, 2, 3, 7, 50].map(backoffSec)).toEqual([10, 20, 40, 600, 600]);
});

it("reserves time strictly inside the margin, including one lost response", () => {
  const clock = { polledAt: NOW, cadenceSec: 120, deadline: sec(180), boundary: null };
  const next = nextCheck(clock, NOW);
  expect(worstDelaySec(next.slotSec)).toBeLessThan(60);
  expect(nextCheck({ ...clock, deadline: sec(120 + worstDelaySec(8)) }, NOW).keepsDeadline).toBe(
    false,
  );
});

it.each([151, 179, 180])(
  "refuses a deadline at 180 after a delayed walk ending at %i",
  (elapsed) => {
    expect(
      nextCheck(
        { polledAt: NOW, cadenceSec: 120, deadline: sec(180), boundary: null },
        sec(elapsed),
      ).keepsDeadline,
    ).toBe(false);
  },
);

it.each(["deadline_at", "confirmation_until", "expires_at"] as const)(
  "uses the first effective limit even when only %s changes",
  (field) => {
    const grant = {
      walk: null,
      polled_at: new Date(NOW),
      poll_started_at: null,
      cadence_sec: 120,
      boundary_at: null,
      deadline_at: new Date(sec(900)),
      expires_at: new Date(sec(900)),
      confirmation_until: new Date(sec(900)),
      [field]: new Date(sec(145)),
    };
    expect(nextCheck(grantClock(grant), NOW).keepsDeadline).toBe(false);
    expect(canLand(grant, sec(109))).toBe(true);
    expect(canLand(grant, sec(110))).toBe(false);
  },
);

it("allows only the covering walk to repair a past limit without extending display or grant expiry", () => {
  const grant = {
    polled_at: new Date(NOW),
    poll_started_at: null,
    cadence_sec: 120,
    boundary_at: null,
    deadline_at: new Date(sec(900)),
    expires_at: new Date(sec(600)),
    confirmation_until: new Date(sec(119)),
    walk: { overlapSince: sec(120) },
  };
  expect(canLand(grant, sec(130))).toBe(true);
  expect(canLand({ ...grant, walk: null }, sec(130))).toBe(false);
  expect(canLand(grant, sec(234))).toBe(true);
  expect(canLand(grant, sec(235))).toBe(false);
  expect(canLand({ ...grant, confirmation_until: new Date(sec(160)) }, sec(130))).toBe(false);
  expect(canLand({ ...grant, expires_at: new Date(sec(165)) }, sec(130))).toBe(false);
  expect(canLand(grant, sec(565))).toBe(false);
  expect(grantClock(grant).deadline).toBe(sec(119));
  expect(nextCheck(grantClock(grant), sec(130)).keepsDeadline).toBe(false);
});

it("bounds an overlapping walk of an unpolled source even with a long grant", () => {
  const grant = {
    polled_at: null,
    poll_started_at: null,
    cadence_sec: 0,
    boundary_at: null,
    deadline_at: null,
    expires_at: new Date(sec(86_400)),
    confirmation_until: null,
    walk: { overlapSince: NOW },
  };
  expect(canLand(grant, sec(294))).toBe(true);
  expect(canLand(grant, sec(295))).toBe(false);
});

it("shows what it holds for an hour after the last answer", () => {
  expect(shownUntil(new Date(NOW).toISOString())).toBe(new Date(sec(3600)).toISOString());
});

describe("a selection not shown yet", () => {
  /** Polled at 0 every 120 s. Its first record needs the poll at 120 by 180, the source itself by 3600. */
  const read = {
    walk: null,
    polled_at: new Date(NOW),
    poll_started_at: null,
    cadence_sec: 120,
    boundary_at: null,
    deadline_at: new Date(sec(180)) as Date | null,
    confirmation_until: new Date(sec(3600)) as Date | null,
    expires_at: new Date(sec(86_400)),
  };

  it("begins where every record outlasts one lost answer", () => {
    expect(canBegin(read, sec(7))).toBe(true);
    expect(canBegin({ ...read, deadline_at: null }, sec(7))).toBe(true);
  });

  it.each([145, 179])("does not begin where one has to be renewed by %i", (limit) => {
    expect(canBegin({ ...read, deadline_at: new Date(sec(limit)) }, sec(7))).toBe(false);
  });

  it.each(["confirmation_until", "expires_at"] as const)(
    "does not begin close to its %s",
    (limit) => {
      const late = { ...read, deadline_at: null, [limit]: new Date(sec(750)) };
      expect(canBegin(late, sec(600))).toBe(true);
      expect(canBegin(late, sec(700))).toBe(false);
    },
  );
});
