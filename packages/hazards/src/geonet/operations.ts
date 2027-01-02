import type {
  AcquisitionDescriptor,
  OperationDescriptor,
} from "@openconditions/ingest-framework/importer";

/** GeoNet's ids of its events. */
export const GEONET_EVENT = "\\d{5,7}|\\d{4}p\\d{6}";

/** How far back every poll reads the catalogue anew, and how long an earthquake is shown. */
export const GEONET_COVERAGE_MS = 72 * 3600_000;

/** How far each list reaches past the one it follows. */
export const GEONET_OVERLAP_MS = 60_000;

/** The events followed at once. With more of them the weakest are left out... */
export const GEONET_MAX_EVENTS = 512;
/** ...and taken in again only once no more than these would be followed. */
export const GEONET_ROOM = 384;

/** The events one poll asks for itself, in three requests each: at a second each, half its time. */
export const GEONET_MAX_READS = 48;

/**
 * The bytes after which a poll asks for no more events: one felt by every
 * station takes up hundreds of kilobytes.
 */
export const GEONET_READ_BYTES = 8_000_000;

/** The list of the coverage, and that of what was updated since the last poll. */
const MAX_LISTS = 2;
const RETRIES = 2;

const EVENT = {
  type: "string",
  pattern: GEONET_EVENT,
  from: ["recent", "window", "retained", "state"],
} as const;
const GEOJSON = "application/vnd.geo+json;version=2";
const QUAKEML = "application/xml";
const beforeSec = (GEONET_COVERAGE_MS + GEONET_OVERLAP_MS) / 1000;

/** A 204 answers with nothing: it says neither that an event exists nor that it was taken back. */
export const GEONET_OPERATIONS: Readonly<Record<string, OperationDescriptor>> = {
  recent: { role: "recent", accept: GEOJSON, arguments: {}, answers: [204], most: 1 },
  // Every event of an interval, of whatever type and a line each: one no longer an earthquake must show.
  window: {
    role: "solutions",
    accept: "text/plain",
    query: {
      starttime: "{start}",
      endtime: "{end}",
      format: "text",
      updatedafter: "{updated}",
    },
    arguments: {
      start: { type: "instant", beforeSec },
      end: { type: "instant", beforeSec },
      updated: { type: "instant", optional: true },
    },
    answers: [204],
    most: MAX_LISTS,
  },
  detail: {
    role: "detail",
    accept: GEOJSON,
    arguments: { item: EVENT },
    answers: [204],
    most: GEONET_MAX_READS,
  },
  history: {
    role: "history",
    accept: GEOJSON,
    arguments: { item: EVENT },
    answers: [204],
    most: GEONET_MAX_READS,
  },
  solution: {
    role: "solutions",
    accept: QUAKEML,
    query: { eventid: "{item}" },
    arguments: { item: EVENT },
    answers: [204],
    most: GEONET_MAX_READS,
  },
};

export const GEONET_ACQUISITION: AcquisitionDescriptor = {
  name: "GeoNet",
  rounds: 24,
  requests: (1 + MAX_LISTS + 3 * GEONET_MAX_READS) * (1 + RETRIES),
  answerBytes: 8_000_000,
  totalBytes: 24_000_000,
  timeoutSec: 300,
  retries: RETRIES,
  covers: {
    operation: "window",
    start: "start",
    end: "end",
    spanSec: GEONET_COVERAGE_MS / 1000,
    unless: "updated",
  },
};
