/**
 * The journey times of a DATEX II v3 `MeasuredDataPublication`, each placed on
 * the exact revision of its route. A reading the parser cannot vouch for has
 * no time, and says so: an earlier time must not stand in for it.
 */
import { flattenString } from "@openconditions/datex2";
import { type RecordSkipReason, recordSkipped } from "@openconditions/ingest-framework";
import type { TravelTimeRoute, TravelTimeRoutes } from "./routes.js";
import { createXmlReader, decimal, prefixedAttribute, type XmlAttributes } from "./xml.js";

/** One minute of one route, as the publisher states it. */
export interface TravelTimeReading {
  /** The period the time holds for, in epoch milliseconds. */
  start: number;
  end: number;
  /** The journey time; absent when the publisher or the parser has none for the period. */
  time?: {
    durationSec: number;
    expectedSec?: number;
    availabilityPct?: number;
    coveragePct?: number;
    timelinessPct?: number;
  };
  /** The publisher marks its own value as faulty. */
  dataError?: true;
}

export interface TravelTimeContext {
  /** When the poll fetched the document (ISO instant). */
  now: string;
  /** Called when a reading names a route or revision the table does not hold. */
  tableOutdated?: () => void;
}

export interface TravelTimeReadingsParser {
  write(chunk: string): void;
  /** One reading for every route of the table. Throws when the document broke off or is another one. */
  close(): ReadonlyMap<string, TravelTimeReading>;
}

/** The method of the routes read here: journey times assembled from the speeds of shorter stretches. */
export const TRAVEL_TIME_METHOD = "reconstituted";

const MINUTE_MS = 60_000;
/** How far a publisher's clock may run ahead of this host's. */
const CLOCK_SKEW_MS = MINUTE_MS;

interface TimeValue {
  duration?: string;
  dataError: boolean;
  scores: XmlAttributes;
}

interface OpenReading {
  id?: string;
  version?: string;
  indexes: (string | undefined)[];
  dataTypes: (string | undefined)[];
  method?: string;
  travelTime?: TimeValue;
  expected?: TimeValue;
  at?: string;
}

/** The start of a stated minute: a zoned instant on the minute, or undefined. */
function minuteOf(text: string | undefined): number | undefined {
  if (!text || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.0+)?(?:Z|[+-]\d{2}:\d{2})$/.test(text))
    return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

/** A quality score from 0 to 100. NDW writes -1 for one it does not have. */
function scoreOf(value: TimeValue, attribute: string): number | undefined {
  const score = decimal(value.scores[attribute]);
  return score !== undefined && score >= 0 && score <= 100 ? score : undefined;
}

function durationOf(value: TimeValue | undefined): number | undefined {
  if (value === undefined || value.dataError) return undefined;
  const seconds = decimal(value.duration);
  return seconds !== undefined && seconds > 0 ? seconds : undefined;
}

export function createTravelTimeReadingsParser(
  sourceId: string,
  table: TravelTimeRoutes,
  ctx: TravelTimeContext,
): TravelTimeReadingsParser {
  const { routes, unread } = table;
  const fetchedAt = Date.parse(ctx.now);
  const readings = new Map<string, TravelTimeReading>();
  let published: number | undefined;
  let referenced = false;
  let site: OpenReading | undefined;
  let value: TimeValue | undefined;

  /** The minute before the publication: when a route without a usable clock had no time. */
  const publishedPeriod = (route: TravelTimeRoute): TravelTimeReading => {
    if (published === undefined) throw new Error("travel times: no usable publicationTime");
    const end = Math.floor(published / MINUTE_MS) * MINUTE_MS;
    return { start: end - route.periodSec * 1000, end };
  };

  const outdated = () => {
    ctx.tableOutdated?.();
    recordSkipped(sourceId, "no_geometry");
  };

  const readingOf = (done: OpenReading, route: TravelTimeRoute): TravelTimeReading => {
    const without = (reason: RecordSkipReason, period = publishedPeriod(route)) => {
      recordSkipped(sourceId, reason);
      return period;
    };
    const start = minuteOf(done.at);
    if (start === undefined) return without("malformed");
    const end = start + route.periodSec * 1000;
    // A reading from the future would stay the latest one until its time came.
    if (end > fetchedAt + CLOCK_SKEW_MS) return without("malformed");
    const period = { start, end };
    if (done.dataTypes.length === 1 && done.dataTypes[0] !== "TravelTimeData")
      return without("unknown_type", period);
    if (
      done.dataTypes.length !== 1 ||
      done.indexes.length !== 1 ||
      done.indexes[0] !== route.index ||
      done.travelTime === undefined
    )
      return without("malformed", period);
    if (done.method !== TRAVEL_TIME_METHOD) return without("unknown_type", period);
    // The error flag and the duration are independent: some faulty values are positive.
    if (done.travelTime.dataError) return { ...period, dataError: true };
    if (decimal(done.travelTime.duration) === undefined) return without("malformed", period);
    const durationSec = durationOf(done.travelTime);
    // -1 is a route with too little data or no traffic, which is no fault of the document.
    if (durationSec === undefined) return period;
    const expectedSec = durationOf(done.expected);
    const availabilityPct = scoreOf(done.travelTime, "accuracy");
    const coveragePct = scoreOf(done.travelTime, "numberOfInputValuesUsed");
    const timelinessPct = scoreOf(done.travelTime, "supplierCalculatedDataQuality");
    return {
      ...period,
      time: {
        durationSec,
        ...(expectedSec !== undefined ? { expectedSec } : {}),
        ...(availabilityPct !== undefined ? { availabilityPct } : {}),
        ...(coveragePct !== undefined ? { coveragePct } : {}),
        ...(timelinessPct !== undefined ? { timelinessPct } : {}),
      },
    };
  };

  const finish = (done: OpenReading) => {
    if (!done.id) return recordSkipped(sourceId, "malformed");
    const route = routes.get(done.id);
    if (route === undefined) {
      // A route the table does not define yet. Those measured another way are not read at all.
      if (!unread.has(done.id) && done.method === TRAVEL_TIME_METHOD) outdated();
      else if (unread.get(done.id) === "unusable") recordSkipped(sourceId, "malformed");
      return;
    }
    if (readings.has(done.id)) {
      // Two statements of one minute: neither can be told to be the right one.
      recordSkipped(sourceId, "malformed");
      readings.set(done.id, publishedPeriod(route));
      return;
    }
    if (done.version !== route.version) {
      outdated();
      readings.set(done.id, publishedPeriod(route));
      return;
    }
    readings.set(done.id, readingOf(done, route));
  };

  const reader = createXmlReader({
    open(name, attributes) {
      switch (name) {
        case "messageContainer":
        case "payload": {
          const version = attributes["modelBaseVersion"];
          if (version !== undefined && version !== "3")
            throw new Error(`travel times: DATEX model version ${version} is not read`);
          if (name === "payload") {
            const type = prefixedAttribute(attributes, "type")?.split(":").at(-1);
            if (type !== "MeasuredDataPublication")
              throw new Error(`travel times: a ${type ?? "untyped"} publication holds no readings`);
          }
          break;
        }
        case "measurementSiteTableReference":
          if (attributes["id"] !== table.tableId || attributes["version"] !== table.tableVersion) {
            ctx.tableOutdated?.();
            throw new Error("travel times: the readings refer to another site table");
          }
          referenced = true;
          break;
        case "siteMeasurements":
          if (!referenced) throw new Error("travel times: readings without a site table reference");
          site = { indexes: [], dataTypes: [] };
          value = undefined;
          break;
        case "measurementSiteReference":
          if (site === undefined) break;
          if (attributes["id"]) site.id = flattenString(attributes["id"]);
          if (attributes["version"]) site.version = attributes["version"];
          break;
        case "physicalQuantity":
          // The outer element carries the index, the inner one of the same name its type.
          if (prefixedAttribute(attributes, "type") === undefined)
            site?.indexes.push(attributes["index"]);
          break;
        case "basicData":
          site?.dataTypes.push(prefixedAttribute(attributes, "type")?.split(":").at(-1));
          break;
        case "travelTime":
          value = { dataError: false, scores: attributes };
          if (site) site.travelTime = value;
          break;
        case "normallyExpectedTravelTime":
          value = { dataError: false, scores: attributes };
          if (site) site.expected = value;
          break;
      }
    },
    close(name, text, path) {
      switch (name) {
        case "publicationTime": {
          const ms = Date.parse(text);
          if (!Number.isFinite(ms) || ms > fetchedAt + CLOCK_SKEW_MS)
            throw new Error("travel times: no usable publicationTime");
          published = ms;
          break;
        }
        case "travelTime":
        case "normallyExpectedTravelTime":
          value = undefined;
          break;
        case "duration":
          if (value) value.duration = text;
          break;
        case "dataError":
          if (value) value.dataError = text === "true" || text === "1";
          break;
        case "travelTimeType":
          if (site) site.method = text;
          break;
        case "timeValue":
          if (site && path.at(-1) === "measurementTimeDefault") site.at = text;
          break;
        case "siteMeasurements":
          if (site) finish(site);
          site = undefined;
          break;
      }
    },
  });

  return {
    write: reader.write,
    close() {
      reader.end();
      if (!referenced) throw new Error("travel times: no readings publication");
      // The publication states every route it has, so one it leaves out has no time now.
      for (const [id, route] of routes) {
        if (!readings.has(id)) readings.set(id, publishedPeriod(route));
      }
      return readings;
    },
  };
}
