import type {
  AcquisitionDescriptor,
  OperationDescriptor,
} from "@openconditions/ingest-framework/importer";

/** GeoNet's ids of its events. */
export const GEONET_EVENT = "\\d{5,7}|\\d{4}p\\d{6}";

/** How far back every poll reads the catalogue anew, and how long an earthquake is shown. */
export const GEONET_COVERAGE_MS = 72 * 3600_000;

/** How far each window reaches past the one it follows. */
export const GEONET_OVERLAP_MS = 60_000;

/** The events one poll may follow. */
export const GEONET_MAX_EVENTS = 512;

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
  recent: { role: "recent", accept: GEOJSON, arguments: {}, answers: [204, 413], most: 1 },
  // Every event of an interval, of whatever type: one no longer an earthquake must show.
  window: {
    role: "solutions",
    accept: QUAKEML,
    query: {
      starttime: "{start}",
      endtime: "{end}",
      format: "xml",
      updatedafter: "{updated}",
    },
    arguments: {
      start: { type: "instant", beforeSec },
      end: { type: "instant", beforeSec },
      updated: { type: "instant", optional: true },
    },
    answers: [204, 413],
    most: 64,
  },
  detail: {
    role: "detail",
    accept: GEOJSON,
    arguments: { item: EVENT },
    answers: [204, 413],
    most: GEONET_MAX_EVENTS,
  },
  history: {
    role: "history",
    accept: GEOJSON,
    arguments: { item: EVENT },
    answers: [204, 413],
    most: GEONET_MAX_EVENTS,
  },
  solution: {
    role: "solutions",
    accept: QUAKEML,
    query: { eventid: "{item}" },
    arguments: { item: EVENT },
    answers: [204, 413],
    most: GEONET_MAX_EVENTS,
  },
};

export const GEONET_ACQUISITION: AcquisitionDescriptor = {
  name: "GeoNet",
  rounds: 320,
  requests: 1_800,
  answerBytes: 8_000_000,
  totalBytes: 32_000_000,
  timeoutSec: 300,
  retries: 2,
  covers: {
    operation: "window",
    start: "start",
    end: "end",
    spanSec: GEONET_COVERAGE_MS / 1000,
    notBy: [413],
    unless: "updated",
  },
};
