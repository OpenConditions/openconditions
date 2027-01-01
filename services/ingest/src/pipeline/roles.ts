import type { CatalogFeed } from "@openconditions/ingest-framework";
import { slotOf } from "../domains.js";
import type { Part } from "./part-evidence.js";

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

/**
 * The roles of a feed that state what is current: those of live states, and where
 * the format reads none apart, the required ones at the feed's own interval. A
 * slower register beside them says what there is, and not how it stands.
 */
export function statingRoles(src: CatalogFeed): string[] {
  const { roles } = slotOf(src);
  const live = liveRoles(src);
  if (live.length > 0) return live;
  const data = dataRoles(src);
  const quickest = data.filter((role) => (src.endpoints[role]?.cadenceSec ?? 0) <= src.cadenceSec);
  const required = quickest.filter(
    (role) => roles[role]?.required !== false && roles[role]?.offers !== true,
  );
  const also = data.filter((role) => roles[role]?.live === true);
  return [...new Set([...(required.length > 0 ? required : quickest), ...also])];
}

/** Which endpoint answers set each deadline of the accepted source. */
export function evidenceRoles(src: CatalogFeed) {
  const specs = slotOf(src).roles;
  const data = dataRoles(src);
  const live = liveRoles(src);
  const offers = data.filter((role) => specs[role]?.offers === true);
  const records = data.filter(
    (role) => !live.includes(role) && !offers.includes(role) && specs[role]?.required !== false,
  );
  return { readings: live, offers, records };
}

/**
 * {@link evidenceRoles} with the offers of a feed that asks no endpoint for them:
 * they come with the register, and stand and fall with it.
 */
export function partRoles(src: CatalogFeed): ReturnType<typeof evidenceRoles> {
  const roles = evidenceRoles(src);
  return { ...roles, offers: roles.offers.length > 0 ? roles.offers : roles.records };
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
  const { readings, offers, records } = partRoles(src);
  const heard = new Map<string, number>();
  for (const role of readings) {
    const base = liveChangesBase(src, role);
    const set = base !== undefined && readings.includes(base) ? base : role;
    heard.set(set, Math.min(heard.get(set) ?? Infinity, cadence(role)));
  }
  const slowest = (seconds: readonly number[]) =>
    seconds.length > 0 ? Math.max(...seconds) : src.cadenceSec;
  return {
    readings: slowest([...heard.values()]),
    offers: slowest(offers.map(cadence)),
    records: slowest(records.map(cadence)),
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
  const roles = partRoles(src);
  const cadence = partCadence(src);
  const tick = pollTickSec(src.cadenceSec);
  const renewal = (part: Part) =>
    cadence[part] +
    (Math.max(0, ...roles[part].map((role) => lateTicks(src, role))) * tick + LONGER_POLL_SEC) / 2;
  return {
    readings: renewal("readings"),
    offers: renewal("offers"),
    records: renewal("records"),
  };
}
