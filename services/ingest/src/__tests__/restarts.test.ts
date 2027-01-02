import { type CatalogFeed, createFetchState } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { slotOf } from "../domains.js";
import { recall, slowAnswers } from "../pipeline/acquisition-cache.js";
import { heardBy } from "../pipeline/heard.js";
import { PARTS, type Part, partRenewal, standsSec, vouchingRoles } from "../pipeline/roles.js";
import { waitingForInput } from "../pipeline/run-fetch.js";
import {
  createRoleState,
  dataRoles,
  keepsAnswers,
  lostAnswerSec,
  nextRequests,
  pollTickSec,
  type RoleState,
  retainedAt,
  rolesDue,
} from "../pipeline/run-types.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";

/**
 * A process that starts lacks the answers the one before it held, and a poll that cannot
 * do without one of them waits for it. What is stored of the feed has to outlast that, for
 * every feed there is, with a volume or without, and however often the process starts.
 */
const T0 = Date.parse("2027-01-01T00:00:00Z");
/** What one poll may take, and may take longer than the one before it. */
const POLL_SEC = 600;

const bulk = [...REPO_CATALOG.feeds, ...REPO_CATALOG.discovered, ...REPO_CATALOG.disabled].filter(
  ({ accessMode }) => accessMode !== "on_demand",
);

interface Restarts {
  /** After which ticks the process starts anew. */
  at: (tick: number) => boolean;
  /** Whether what it kept on its volume is there again. */
  volume: boolean;
  /** The first poll that asks again for what was lost brings nothing. */
  fails?: true;
}

/** One feed over some ticks: the longest from one acceptance of each part to the next, in seconds, and when each endpoint was asked. */
function run(feed: CatalogFeed, ticks: number, restarts: Restarts) {
  const slot = slotOf(feed);
  const tickSec = pollTickSec(feed.cadenceSec);
  const state = createFetchState();
  const requested: Record<string, number> = {};
  const unanswered: Record<string, number> = {};
  let failing = restarts.fails === true;
  const asked: Record<string, number[]> = {};
  /** When each endpoint was last accepted for each part. */
  const accepted = new Map<string, number>();
  const longest: Record<Part, number> = { readings: 0, offers: 0, records: 0 };
  let roles: RoleState = createRoleState();
  let kept = slowAnswers(feed, roles, state);
  for (let tick = 0; tick < ticks; tick++) {
    const now = T0 + tick * tickSec * 1000;
    const spent = { requested, unanswered };
    const due = rolesDue(feed, roles, now, undefined, spent);
    const next = nextRequests(feed, roles, spent);
    if (due.length > 0 && waitingForInput(feed, slot, roles, due, now, next) === undefined) {
      // Changes are asked for from the list they are counted from.
      const answers = due.filter((role) => {
        const base = feed.endpoints[role]?.changesSince && slot.roles[role]?.accumulatesSince;
        return !base || due.includes(base) || retainedAt(roles, base) !== undefined;
      });
      for (const role of answers) {
        requested[role] = now;
        asked[role] = [...(asked[role] ?? []), now];
      }
      if (failing && tick > 0 && answers.length === dataRoles(feed).length) {
        failing = false;
        for (const role of answers) unanswered[role] = 1;
      } else {
        for (const role of answers) {
          delete unanswered[role];
          roles.lastFetchedAt[role] = now;
          roles.acceptedRevision[role] = tick;
          if (keepsAnswers(feed))
            roles.payloads[role] = [
              { data: Buffer.from(role), gzipped: false, bytes: role.length },
            ];
        }
        const { parts } = heardBy(feed, roles, answers, { reads: true, states: "heard" });
        for (const part of PARTS)
          for (const role of parts[part]) accepted.set(`${part} ${role}`, now);
        kept = slowAnswers(feed, roles, state);
      }
    }
    for (const part of PARTS) {
      for (const role of vouchingRoles(feed, part)) {
        const since = (now - (accepted.get(`${part} ${role}`) ?? T0)) / 1000;
        longest[part] = Math.max(longest[part], since + tickSec);
      }
    }
    if (restarts.at(tick)) {
      roles = createRoleState();
      if (restarts.volume) recall(roles, state, feed, kept);
    }
  }
  return { longest, asked };
}

/** The feeds of which a part lapses before it is renewed, with how long it stands and how long it took. */
function lapsing(restarts: Restarts, among = (_: CatalogFeed) => true): string[] {
  return bulk.filter(among).flatMap((feed) => {
    const ticks = Math.ceil((3 * 3600) / pollTickSec(feed.cadenceSec)) + 4;
    const { longest } = run(feed, ticks, restarts);
    const renewal = partRenewal(feed);
    return PARTS.flatMap((part) => {
      const stands = standsSec(part, renewal[part]);
      const took = longest[part] + POLL_SEC;
      return took > stands ? [`${feed.id} ${part}: stands ${stands} s, took ${took} s`] : [];
    });
  });
}

describe("what a feed says outlasts a start of the process", () => {
  it.each([
    ["with its volume", true],
    ["without one", false],
  ] as const)("%s, right after everything was asked", (_, volume) => {
    expect(lapsing({ at: (tick) => tick === 0, volume })).toEqual([]);
  });

  it("without a volume, though the first poll that asks for all of it again fails", () => {
    const after = { at: (tick: number) => tick === 0, volume: false };
    // Only where a slower answer was lost: two failures in a row are another matter.
    const waits = (feed: CatalogFeed) =>
      dataRoles(feed).some((role) => feed.endpoints[role]!.cadenceSec > lostAnswerSec(feed));
    expect(lapsing({ ...after, fails: true }, waits)).toEqual([]);
  });

  it.each([
    ["with its volume", true],
    ["without one", false],
  ] as const)("%s, though it starts anew after every tick", (_, volume) => {
    expect(lapsing({ at: () => true, volume })).toEqual([]);
  });

  it("asks a publisher no more often for that than every quarter of an hour", () => {
    for (const feed of bulk) {
      const ticks = Math.ceil((2 * 3600) / pollTickSec(feed.cadenceSec)) + 2;
      const { asked } = run(feed, ticks, { at: () => true, volume: false });
      for (const [role, times] of Object.entries(asked)) {
        const least = Math.min(feed.endpoints[role]!.cadenceSec, 900) * 1000 - 10_000;
        for (const [i, at] of times.slice(1).entries())
          expect(at - times[i]!, `${feed.id} ${role}`).toBeGreaterThanOrEqual(least);
      }
    }
    // A key may have each of EIPA's static files ten times an hour.
    const eipa = repoFeed("pl-eipa-charging");
    const { asked } = run(eipa, 13, { at: () => true, volume: false });
    for (const role of ["pools", "stations", "points", "operators", "dictionary"])
      expect(asked[role]!.length, role).toBeLessThanOrEqual(10);
  });
});
