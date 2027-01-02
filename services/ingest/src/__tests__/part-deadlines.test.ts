import type { CatalogFeed } from "@openconditions/ingest-framework";
import { describe, expect, it } from "vitest";
import { slotOf } from "../domains.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import {
  confirmingRoles,
  endpointsOf,
  listingRoles,
  PARTS,
  type Part,
  partCadence,
  partRenewal,
  standsSec,
  vouchingRoles,
} from "../pipeline/roles.js";
import {
  createRoleState,
  dataRoles,
  fetchOrder,
  liveChangesBase,
  liveRoles,
  pollTickSec,
  rolesDue,
} from "../pipeline/run-types.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";

/**
 * What is stored of a feed stands until the polls that state it should have come
 * again. No endpoint that says nothing of it makes that longer, and no single failed poll
 * makes it too short.
 */
const HOUR = 3600;
const DAY = 86_400;
const stands = (feed: CatalogFeed) => {
  const renewal = partRenewal(feed);
  const hours = (part: Part) => standsSec(part, renewal[part]) / HOUR;
  return { readings: hours("readings"), offers: hours("offers"), records: hours("records") };
};
const bulk = [...REPO_CATALOG.feeds, ...REPO_CATALOG.discovered, ...REPO_CATALOG.disabled].filter(
  (feed) => feed.accessMode !== "on_demand",
);

/**
 * The seconds from the end of a quick poll that asked for everything to the end of a
 * long one that brings all of `roles` again, when nothing was accepted from the
 * `failures` polls between them. An endpoint asked after another one of its poll starts
 * a minute late.
 */
function renewedAfter(feed: CatalogFeed, roles: readonly string[], failures: number): number {
  const tick = pollTickSec(feed.cadenceSec) * 1000;
  const order = fetchOrder(feed, dataRoles(feed));
  const cadence = (role: string) => feed.endpoints[role]!.cadenceSec;
  /** The tick of the next request for `role`, its last one made at `last`, after `unanswered` in vain. */
  const next = (role: string, last: number, unanswered: number) => {
    const state = createRoleState();
    // The worker still holds the answer that stands.
    state.lastFetchedAt[role] = 0;
    const spent = { requested: { [role]: last }, unanswered: { [role]: unanswered } };
    const wait = unanswered > 0 ? 0 : cadence(role) * 1000;
    let at = Math.max(1, Math.floor((last + wait) / tick) - 1) * tick;
    while (at <= last || !rolesDue(feed, state, at, undefined, spent).includes(role)) at += tick;
    return at;
  };
  const ends = roles.map((role) => {
    const before = order.slice(0, order.indexOf(role));
    const first = before.length > 0 ? 60_000 : 0;
    const again = before.some((other) => cadence(other) <= cadence(role)) ? 60_000 : 0;
    let at = next(role, first, 0);
    for (let failed = 1; failed <= failures; failed++) at = next(role, at + again, failed);
    return at;
  });
  return Math.max(...ends) / 1000 + 540;
}

describe("what each endpoint says of its source", () => {
  const facts = (id: string) =>
    Object.fromEntries(
      Object.entries(endpointsOf(repoFeed(id))).map(([role, { confirms, vouches, base }]) => [
        role,
        [...(confirms ? ["confirms"] : []), ...vouches, ...(base ? [`through ${base}`] : [])],
      ]),
    );

  it("leaves no part of any feed without an endpoint that vouches for it", () => {
    for (const feed of [...bulk, ...REPO_CATALOG.feeds]) {
      for (const part of PARTS) expect(vouchingRoles(feed, part), feed.id).not.toEqual([]);
      expect(confirmingRoles(feed), feed.id).not.toEqual([]);
      for (const { base, vouches } of Object.values(endpointsOf(feed)))
        if (base) expect([vouches, endpointsOf(feed)[base]?.confirms], feed.id).toEqual([[], true]);
    }
  });

  it("lets no endpoint vouch for anything that only describes what others list", () => {
    const described = bulk.flatMap((feed) =>
      Object.entries(endpointsOf(feed)).filter(([role]) => slotOf(feed).roles[role]?.beside),
    );
    expect(described.length).toBeGreaterThan(5);
    for (const [role, facts] of described)
      expect(facts, role).toEqual({ confirms: false, vouches: [] });
  });

  it("finds one to confirm a feed that is polled more often than any of them is asked", () => {
    const { status: _, ...endpoints } = repoFeed("fr-irve-charging").endpoints;
    const feed = { ...repoFeed("fr-irve-charging"), endpoints };
    expect(feed.cadenceSec).toBeLessThan(endpoints["main"]!.cadenceSec);
    expect(endpointsOf(feed)).toEqual({
      main: { confirms: true, vouches: ["readings", "records"] },
      tariffs: { confirms: false, vouches: ["offers"] },
    });
  });

  it.each([
    ["nl-ndw-flow", { main: ["confirms", "readings", "offers", "records"] }],
    // The shapes of the areas place a warning. They do not say that it stands.
    [
      "de-dwd-alerts",
      { alerts: ["confirms", "readings", "offers", "records"], areas: [] as string[] },
    ],
    [
      "fr-irve-charging",
      { main: ["records"], status: ["confirms", "readings"], tariffs: ["offers"] },
    ],
    // How many spaces are free needs both files, and so does the car park.
    [
      "sg-hdb-parking",
      { sites: ["offers", "records"], status: ["confirms", "readings", "offers", "records"] },
    ],
    [
      "de-bw-mobidata-parking",
      {
        main: ["confirms", "readings", "offers", "records"],
        sources: ["offers", "records"],
        spots: ["confirms", "readings"],
      },
    ],
    [
      "de-bw-mobidata-charging",
      {
        main: ["records"],
        status: ["confirms", "readings"],
        changes: ["confirms", "through status"],
        tariffs: ["offers"],
        associations: ["offers"],
        sources: [],
      },
    ],
    // Its prices come with the live states.
    [
      "pl-eipa-charging",
      {
        pools: ["records"],
        stations: ["records"],
        points: ["records"],
        operators: [],
        dictionary: [],
        status: ["confirms", "readings", "offers"],
      },
    ],
  ])("knows it of %s", (id, said) => {
    expect(facts(id)).toEqual(said);
  });
});

describe("how long each part of a feed stands", () => {
  it("counts a warning by the polls of warnings, not by the shapes of its areas", () => {
    const dwd = repoFeed("de-dwd-alerts");
    expect(dwd.endpoints["areas"]?.cadenceSec).toBe(30 * DAY);
    expect(partCadence(dwd).records).toBe(dwd.endpoints["alerts"]?.cadenceSec);
    expect(stands(dwd).records).toBe(1);
    expect(stands(repoFeed("eu-meteoalarm-alerts")).records).toBe(1);
  });

  it("counts stations, prices and states each by its own", () => {
    // Stations and states every minute, prices every hour.
    expect(partCadence(repoFeed("gb-plug-charging"))).toEqual({
      readings: 60,
      offers: HOUR,
      records: 60,
    });
    // Prices come with the states, everything else four times a day.
    expect(partCadence(repoFeed("pl-eipa-charging"))).toEqual({
      readings: 300,
      offers: 300,
      records: 6 * HOUR,
    });
    // The changes renew what the hourly list stated.
    expect(partCadence(repoFeed("de-bw-mobidata-charging")).readings).toBe(300);
    // An operator who asks for the states every third day sees them stand for that long.
    const slow = withSettings(repoFeed("fr-irve-charging"), {
      ...DEFAULT_SETTINGS,
      cadence: { status: 3 * DAY },
    });
    expect(partCadence(slow)).toEqual({ readings: 3 * DAY, offers: DAY, records: DAY });
  });

  it("lets prices without an endpoint of their own come and go with the register", () => {
    const feed = repoFeed("nl-ndw-charging");
    const { tariffs: _, ...endpoints } = feed.endpoints;
    expect(endpointsOf({ ...feed, endpoints })).toEqual({
      main: { confirms: true, vouches: ["readings", "offers", "records"] },
    });
  });

  /** The parts of the catalogue's feeds that lapse when that many polls in a row bring nothing. */
  const lapsed = (
    failures: number,
    among: (roles: readonly string[], feed: CatalogFeed) => boolean,
  ) => {
    const short: string[] = [];
    for (const feed of bulk) {
      const hours = stands(feed);
      // A list and its changes renew each other, the quicker one first.
      const live = liveRoles(feed);
      const readings = live.filter(
        (role) =>
          liveChangesBase(feed, role) !== undefined ||
          !live.some((other) => liveChangesBase(feed, other) === role),
      );
      const roles: Record<Part, string[]> = {
        readings,
        offers: vouchingRoles(feed, "offers"),
        records: vouchingRoles(feed, "records"),
      };
      for (const [part, own] of Object.entries(roles) as [Part, string[]][]) {
        if (own.length === 0 || !among(own, feed)) continue;
        const needs = renewedAfter(feed, own, failures);
        if (hours[part] * HOUR < needs)
          short.push(`${feed.id} ${part}: ${hours[part]}h < ${needs / HOUR}h`);
      }
    }
    return short;
  };

  it("outlasts one failed poll of every endpoint of every feed", () => {
    expect(lapsed(1, () => true)).toEqual([]);
  });

  it("outlasts many where an endpoint is slower than the polls that ask for it again", () => {
    const slower = (least: number) => (roles: readonly string[], feed: CatalogFeed) =>
      roles.every((role) => {
        const { cadenceSec } = feed.endpoints[role]!;
        return cadenceSec >= least && cadenceSec > pollTickSec(feed.cadenceSec);
      });
    expect(lapsed(2, slower(0))).toEqual([]);
    expect(lapsed(5, slower(6 * HOUR))).toEqual([]);
    expect(lapsed(12, slower(DAY))).toEqual([]);
    // One asked at every poll is asked again at the next, and its part is gone with the second or a later failure.
    expect(lapsed(2, () => true)).not.toEqual([]);
  });
});

it("says whose word a list of records is, of the endpoints that answered", () => {
  const listing = (id: string, said: string[]) => listingRoles(repoFeed(id), said);
  // A register beside live states, and beside an endpoint that says how full its sites are.
  expect(listing("fr-irve-charging", ["main", "status", "tariffs"])).toEqual(["main"]);
  expect(listing("it-32-opendatahub-parking", ["sites", "status"])).toEqual(["sites"]);
  expect(listing("fr-irve-charging", ["status"])).toEqual([]);
  // Without an answer of it, what the other one lists is its own.
  expect(listing("it-32-opendatahub-parking", ["status"])).toEqual(["status"]);
  expect(listing("de-bb-potsdam-parking", ["main"])).toEqual(["main"]);
});
