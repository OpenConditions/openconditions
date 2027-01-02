/**
 * What one caller may make the public API do, all in one place. Nothing here is
 * about how many callers there are: each is bounded by itself, and what they
 * share (memory, connections to the database) is bounded for all of them together.
 *
 * Every request of the public scope
 * - takes its route's `cost`, {@link FOLD_COST} where it folds, and one more for each {@link BYTES_PER_TOKEN} of its
 *   answer, from the `RATE_LIMIT_MAX` its client has a minute;
 * - is one of at most {@link atWork} of its client that are worked on at a time, and
 *   of {@link MOST_WAITING} that wait for that; more are refused;
 * - reads from the database within its statement timeout (20 s), and no more than
 *   {@link readBytes}, however large its publishers made the records;
 * - is answered within {@link answerBytes} for all answers still being written, of
 *   which one client may hold a quarter, and has to be taken in by its
 *   {@link answerDeadlineMs}.
 * The operator's requests take no allowance and no place; the rest holds for them too.
 */

import { MOST_EXAMINED } from "@openconditions/core";
import { heapShare } from "../heap.js";

const MB = 1024 * 1024;

/** Requests of one client worked on at once: one connection of the API's is always left to others. */
export const atWork = (connections: number): number => Math.max(1, connections - 1);

/** Requests of one client that are worked on or wait for their turn. */
export const MOST_WAITING = 24;

export const BYTES_PER_TOKEN = 2 * MB;

/** What the rows of one read may come to, as the database sends them. */
export const readBytes = (): number => heapShare(32, 16, 128);

/** What a complete feed, which is read in several pages, may bring in all. */
export const completeReadBytes = (): number => heapShare(16, 32, 256);

/** What all answers that are still being written may hold together. */
export const answerBytes = (): number => heapShare(16, 32, 256);

/** What the live streams' snapshots may hold together, one for each filter. */
export const streamBytes = (): number => heapShare(16, 32, 256);

/** Live streams of one client at once; `STREAM_MAX_CONNECTIONS` bounds everyone's. */
export const STREAMS_PER_CLIENT = 4;

const GRACE_MS = 30_000;
/** The least a client has to take in on average once {@link GRACE_MS} are over, in bytes a second. */
const LEAST_RATE = 32 * 1024;

/** How long a client may take for so many bytes before its connection is closed. */
export const answerDeadlineMs = (bytes: number): number => GRACE_MS + (bytes / LEAST_RATE) * 1000;

/** TraFF sessions of one client, of the 1024 there may be. */
export const TRAFF_SESSIONS_PER_CLIENT = 32;

interface RouteBound {
  /** What a request takes of its client's allowance, whatever it answers. */
  cost: number;
  /** What bounds the work of one, beside what holds for every route. */
  bounded: string;
}

const PAGE =
  "a page of at most 5000 records, in the order of an index; matches that are rare can take a look at every current record";
const WALK = `a page of at most 5000 records, out of at most ${MOST_EXAMINED.toLocaleString("en")} looked through where no index finds the matches`;
const LOOKUP = "one record by its id, with what hangs on it";
const SCAN = "one statement over current rows only, which the statement timeout ends";
const COMPLETE = "at most 20,000 situations and 32 MiB of answer, else 413";
const FOLD = "folding takes a fixed number of steps, about a quarter of a second";

/**
 * Every public route of ingest, by its pattern. A route without an entry fails a test,
 * and costs as much as the dearest until it has one.
 */
export const ROUTE_BOUNDS: Readonly<Record<string, RouteBound>> = {
  "/status": { cost: 0, bounded: "reads nothing" },
  "/openapi.json": { cost: 1, bounded: "one document, made once" },
  "/taxonomy": { cost: 1, bounded: "one document, made once" },
  "/schemas/*": { cost: 1, bounded: "one document of the registry" },
  "/sources": { cost: 1, bounded: "the catalogue" },
  "/coverage": { cost: 5, bounded: SCAN },
  "/feeds/status": { cost: 3, bounded: "the catalogue and a row for each of its feeds" },

  "/situations": { cost: 1, bounded: `${PAGE}; ${FOLD}` },
  "/situations.geojson": { cost: 1, bounded: `${PAGE}; ${FOLD}` },
  "/situations.jsonld": { cost: 1, bounded: `${PAGE}; ${FOLD}` },
  "/datex2/situations.xml": { cost: 1, bounded: `${PAGE}; ${FOLD}` },
  "/situations/:id": { cost: 1, bounded: LOOKUP },
  "/history/:class/:id": { cost: 1, bounded: "the newest 500 revisions of one record" },
  "/traff.xml": {
    cost: 5,
    bounded: `${COMPLETE}; ${FOLD}; of subscriptions, one of a client at a time`,
  },
  "/traff/comaps.xml": {
    cost: 5,
    bounded: `${COMPLETE}; one of a client and four in all at a time`,
  },
  "/cifs.xml": { cost: 5, bounded: `${COMPLETE}; ${FOLD}` },
  "/cifs.json": { cost: 5, bounded: `${COMPLETE}; ${FOLD}` },
  "/stream": {
    cost: 5,
    bounded:
      "at most 20,000 situations, else 413; one snapshot for each filter, read by one poll at a time for all of them",
  },

  "/features": {
    cost: 1,
    bounded: `${WALK}; on-demand sources within their own budget and deadline`,
  },
  "/features.geojson": { cost: 1, bounded: WALK },
  "/features.jsonld": { cost: 1, bounded: WALK },
  "/features/:id": { cost: 1, bounded: `${LOOKUP}; on-demand sources within their own budget` },
  "/offers": {
    cost: 1,
    bounded: `${PAGE}; on-demand sources within their own budget and deadline`,
  },
  "/offers/:id": { cost: 1, bounded: LOOKUP },
  "/observations/latest": {
    cost: 1,
    bounded: `${WALK}; on-demand sources within their own budget and deadline`,
  },
  "/observations": { cost: 1, bounded: "at most 5000 readings or rollups of one series" },
  "/observations/grid": { cost: 3, bounded: "a fixed number of cells; one statement" },

  "/valhalla/exclusions.json": { cost: 5, bounded: SCAN },
  "/segments/conditions.json": { cost: 5, bounded: SCAN },
  "/segments.geojson": { cost: 5, bounded: "at most 20,000 segments" },
  "/segments/speed.csv": { cost: 10, bounded: "the speeds in effect, at most 32 MiB" },
  "/segments/speed-ways.csv": { cost: 10, bounded: "at most 250,000 way ids, else 503" },
  "/segments/profiles.json": { cost: 20, bounded: "at most 65,536 weekly profiles and 64 MiB" },
};

const DEAREST = Math.max(...Object.values(ROUTE_BOUNDS).map(({ cost }) => cost));

/** What folding adds to that, where a request asks for it. */
const FOLD_COST = 4;

/** What a request to a route costs its client; an unknown path costs as much as a small one. */
export const costOf = (route: string | undefined, query: unknown): number =>
  route === undefined
    ? 1
    : (ROUTE_BOUNDS[route]?.cost ?? DEAREST) +
      ((query as { dedupe?: unknown } | undefined)?.dedupe === "1" ? FOLD_COST : 0);
