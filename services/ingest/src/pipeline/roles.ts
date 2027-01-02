import { sessionOf } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { slotOf } from "../domains.js";

/** What a source states, each part with an end of its own (`conditions.source_evidence`). */
export const PARTS = ["readings", "offers", "records"] as const;
export type Part = (typeof PARTS)[number];

/** The shortest time each part stands after it was accepted. */
const LEAST_SEC: Record<Part, number> = { readings: 1800, offers: 3600, records: 3600 };

/** For how long a part stands that is renewed in this interval (`partRenewal`). */
export const standsSec = (part: Part, intervalSec: number): number =>
  Math.max(LEAST_SEC[part], 2 * intervalSec);

/** The data endpoints of a feed: those its format parses itself, not reference data. */
export function dataRoles(src: CatalogFeed): string[] {
  return Object.entries(src.endpoints)
    .filter(([, endpoint]) => endpoint.decoder === undefined)
    .map(([role]) => role);
}

/** The data roles of a feed its format reads as live states only. */
export function liveRoles(src: CatalogFeed): string[] {
  const { roles } = slotOf(src);
  return dataRoles(src).filter((role) => roles[role]?.status === true);
}

/** A whole list whose live states this role can bring up to date from a supplied instant. */
export function liveChangesBase(src: CatalogFeed, role: string): string | undefined {
  if (!src.endpoints[role]?.changesSince) return undefined;
  const { roles } = slotOf(src);
  const base = roles[role]?.accumulatesSince;
  return roles[role]?.status && base && roles[base]?.states === "whole" ? base : undefined;
}

/** What a data endpoint says of its source. */
export interface EndpointFacts {
  /** It states how things stand now. A slower register beside it says what there is, and not how it stands. */
  confirms: boolean;
  /** The parts that stand for as long as its answers do (`conditions.source_endpoint`). */
  vouches: readonly Part[];
  /** The whole list it gives the changes of: it vouches for nothing itself, and through that for its states. */
  base?: string;
}

/**
 * What each data endpoint of a feed says of its source, the one place that decides it:
 * its live states, or else what it is asked for at the feed's own interval, confirm how
 * things stand and vouch for the readings. Prices vouch for the offers, which come with
 * the register where nothing is asked for them. The required rest vouches for the records.
 * A session reads all its answers as one. An endpoint that only describes what others
 * list says nothing by itself.
 */
export function endpointsOf(src: CatalogFeed): Record<string, EndpointFacts> {
  const slot = slotOf(src);
  const specs = slot.roles;
  const all = dataRoles(src);
  const data = all.filter((role) => specs[role]?.beside !== true);
  const live = liveRoles(src);
  const offers = data.filter((role) => specs[role]?.offers === true);
  const register = data.filter(
    (role) => !live.includes(role) && !offers.includes(role) && specs[role]?.required !== false,
  );
  const cadence = (role: string) => src.endpoints[role]?.cadenceSec ?? 0;
  const own = Math.max(src.cadenceSec, Math.min(...data.map(cadence)));
  const quickest = data.filter((role) => cadence(role) <= own);
  const required = quickest.filter(
    (role) => specs[role]?.required !== false && !offers.includes(role),
  );
  const confirming = sessionOf(slot, src)
    ? data
    : live.length > 0
      ? live
      : data.filter(
          (role) =>
            specs[role]?.live === true ||
            (required.length > 0 ? required : quickest).includes(role),
        );
  // A feed of live states alone has no other word on its records.
  const records = register.length > 0 ? register : confirming;
  const by: Record<Part, readonly string[]> = {
    readings: confirming,
    offers: offers.length > 0 ? offers : records,
    records,
  };
  return Object.fromEntries(
    all.map((role): [string, EndpointFacts] => {
      const base = liveChangesBase(src, role);
      const through = base !== undefined && live.includes(base) ? { base } : {};
      return [
        role,
        {
          confirms: confirming.includes(role),
          vouches: PARTS.filter(
            (part) => by[part].includes(role) && !(part === "readings" && "base" in through),
          ),
          ...through,
        },
      ];
    }),
  );
}

/** The endpoints of a feed that state how things stand: a poll hears that from those it asks. */
export const confirmingRoles = (src: CatalogFeed): string[] =>
  Object.entries(endpointsOf(src)).flatMap(([role, { confirms }]) => (confirms ? [role] : []));

/**
 * Whether a poll of the feed is accepted whole or not at all, since its endpoints make sense
 * only together: a session, a rolling bulletin, a format that says so, and a feed of which
 * nothing may be kept for the next poll.
 */
export function acceptedWhole(src: CatalogFeed): boolean {
  const slot = slotOf(src);
  return (
    sessionOf(slot, src) !== undefined ||
    slot.messageWindow !== undefined ||
    slot.coherent === true ||
    slot.atomicMeasurements === true ||
    src.rawRetention === "none"
  );
}

/** The endpoints whose answers a part of a feed stands by. */
export const vouchingRoles = (src: CatalogFeed, part: Part): string[] =>
  Object.entries(endpointsOf(src)).flatMap(([role, { vouches }]) =>
    vouches.includes(part) ? [role] : [],
  );

/**
 * Of the endpoints that answered (`said`), those whose word a list of records is. Where a slower
 * register says what there is and another endpoint how it stands, it is the register's.
 */
export function listingRoles(src: CatalogFeed, said: readonly string[]): string[] {
  const vouching = vouchingRoles(src, "records").filter((role) => said.includes(role));
  const confirming = confirmingRoles(src);
  const register = vouching.filter((role) => !confirming.includes(role));
  return register.length > 0 ? register : vouching;
}

/**
 * The seconds between a feed's scheduler ticks: its cadence, at most an hour.
 * Cron steps cannot span more than an hour of minutes, so a feed slower than
 * that ticks hourly and polls on the tick its cadence ends.
 */
export function pollTickSec(cadenceSec: number): number {
  return Math.min(cadenceSec, 3600);
}

/**
 * Fetch a listing before the role that reads its ids (`each`), and a
 * snapshot before the changes that depend on it. Fetch the plain roles
 * before per-item roles. A per-item sweep can take minutes
 * (one request per id under the feed's rate limit), and the poll is read as
 * of its start, so a role fetched after the sweep would carry states newer
 * than the time they are dated to. The order within each group is the feed's
 * own.
 */
export function fetchOrder(src: CatalogFeed, due: readonly string[]): string[] {
  const sources = new Set(
    Object.values(src.endpoints).flatMap((endpoint) => (endpoint.each ? [endpoint.each.role] : [])),
  );
  for (const [index, role] of due.entries()) {
    if (!src.endpoints[role]?.changesSince) continue;
    const snapshot = slotOf(src).roles[role]?.accumulatesSince;
    if (snapshot && due.includes(snapshot, index + 1)) sources.add(snapshot);
  }
  const perItem = (role: string) => src.endpoints[role]?.each !== undefined;
  return [
    ...due.filter((role) => sources.has(role)),
    ...due.filter((role) => !sources.has(role) && !perItem(role)),
    ...due.filter((role) => !sources.has(role) && perItem(role)),
  ];
}

/**
 * The seconds between two answers that state each part of a feed: the interval of
 * the slowest endpoint it is read from, and never that of one that says nothing
 * about it. A live list and the changes since it are two ways to hear the same,
 * so the quicker one counts. What no endpoint of its own states comes with every poll.
 */
export function partCadence(src: CatalogFeed): Record<Part, number> {
  const cadence = (role: string) => src.endpoints[role]?.cadenceSec ?? src.cadenceSec;
  const endpoints = endpointsOf(src);
  const heard = new Map<string, number>();
  for (const role of liveRoles(src)) {
    const list = endpoints[role]?.base ?? role;
    heard.set(list, Math.min(heard.get(list) ?? Infinity, cadence(role)));
  }
  const slowest = (seconds: readonly number[]) =>
    seconds.length > 0 ? Math.max(...seconds) : src.cadenceSec;
  return {
    readings: slowest([...heard.values()]),
    offers: slowest(vouchingRoles(src, "offers").map(cadence)),
    records: slowest(vouchingRoles(src, "records").map(cadence)),
  };
}

/** What one poll may take longer than the one before it. */
const LONGER_POLL_SEC = 600;

/**
 * How many ticks the next two requests of an endpoint can come late together. Its
 * interval counts from its own request, and one that had to wait for another endpoint
 * of its poll misses the tick at which it would be due to the second.
 */
function lateTicks(src: CatalogFeed, role: string): number {
  const cadence = (name: string) => src.endpoints[name]?.cadenceSec ?? src.cadenceSec;
  if (cadence(role) > src.cadenceSec) return 2;
  const order = fetchOrder(src, dataRoles(src));
  const before = order.slice(0, order.indexOf(role));
  if (before.some((other) => cadence(other) <= cadence(role))) return 2;
  // Behind a slower endpoint alone it waits only in the polls that ask for that as well.
  return before.length > 0 ? 1 : 0;
}

/**
 * The interval the deadline of each part is counted by: twice that outlasts one
 * failed poll of every endpoint the part is read from, until the next one ended.
 */
export function partRenewal(src: CatalogFeed): Record<Part, number> {
  const cadence = partCadence(src);
  const tick = pollTickSec(src.cadenceSec);
  const renewal = (part: Part) => {
    const roles = part === "readings" ? liveRoles(src) : vouchingRoles(src, part);
    const late = Math.max(0, ...roles.map((role) => lateTicks(src, role)));
    return cadence[part] + (late * tick + LONGER_POLL_SEC) / 2;
  };
  return {
    readings: renewal("readings"),
    offers: renewal("offers"),
    records: renewal("records"),
  };
}
