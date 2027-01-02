/**
 * The journey times of a DATEX II v3 `MeasuredDataPublication`, each placed on
 * the exact revision of its route. A reading the parser cannot vouch for has
 * no time, and says so: an earlier time must not stand in for it. A document
 * the parser cannot vouch for is refused whole, and changes nothing.
 */
import { flattenString } from "@openconditions/datex2";
import {
  countSkipped,
  keepStored,
  type RecordSkipReason,
} from "@openconditions/ingest-framework/importer";
import { sourceRecordId } from "@openconditions/model";
import { prefixedAttribute, type XmlAttributes } from "../datex-document.js";
import { PERIOD_SEC, type TravelTimeRoute, type TravelTimeRoutes } from "./routes.js";
import { createXmlReader, decimal, requireVersion3, zonedTime } from "./xml.js";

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
  /** One reading for every route of the table. Throws when the document broke off or cannot be relied on. */
  close(): ReadonlyMap<string, TravelTimeReading>;
}

/** The method of the routes read here: the times of shorter stretches, added up. */
export const TRAVEL_TIME_METHOD = "reconstituted";

const PERIOD_MS = PERIOD_SEC * 1000;
/** How far a publisher's clock may run ahead of this host's. */
const CLOCK_SKEW_MS = 60_000;

/** The attributes of a duration that carry the publisher's quality scores. */
const SCORES = {
  availabilityPct: "accuracy",
  coveragePct: "numberOfInputValuesUsed",
  timelinessPct: "supplierCalculatedDataQuality",
} as const;

/**
 * What may stand beside a value and change what it means: a time or period of
 * its own, a place of its own, a fault. The profile uses none of them, so a
 * reading that does is not one the route's definition explains.
 */
const OVERRIDES = new Set([
  "measurementOrCalculationTime",
  "period",
  "pertinentLocation",
  "physicalQuantityFault",
]);
/** Elements that change nothing as long as they state this. */
const EXPECTED: Readonly<Record<string, readonly string[]>> = {
  // The default the profile prescribes. A middle or an end would date the minute wrongly.
  timeMeaning: ["beginTime"],
  forecast: ["false", "0"],
  vehicleType: ["anyVehicle"],
};

/** Every value is kept as stated and as often: two of them are no better than none. */
interface Duration {
  seconds: string[];
  errors: string[];
  scores: XmlAttributes;
}

interface OpenReading {
  references: { id?: string; version?: string }[];
  indexes: (string | undefined)[];
  dataTypes: (string | undefined)[];
  methods: string[];
  travelTimes: Duration[];
  expected: Duration[];
  times: string[];
  overridden: boolean;
}

const isFaulty = ({ errors }: Duration) => errors[0] === "true" || errors[0] === "1";

/**
 * Whether a duration says one thing: at most one flag, a real one; one number,
 * which only a faulty value may lack; and no score that is no number.
 */
function isCoherent(value: Duration): boolean {
  const { seconds, errors, scores } = value;
  return (
    errors.length <= 1 &&
    errors.every((e) => ["true", "false", "1", "0"].includes(e)) &&
    seconds.length <= 1 &&
    (seconds.length === 1 || isFaulty(value)) &&
    seconds.every((s) => decimal(s) !== undefined) &&
    Object.values(SCORES).every(
      (name) => scores[name] === undefined || decimal(scores[name]) !== undefined,
    )
  );
}

/** The seconds of a value that has any. -1 stands for none. */
function secondsOf(value: Duration | undefined): number | undefined {
  if (value === undefined || isFaulty(value)) return undefined;
  const seconds = decimal(value.seconds[0]);
  return seconds !== undefined && seconds > 0 ? seconds : undefined;
}

/** The scores from 0 to 100 a value has. NDW writes -1 for one it does not have. */
function scoresOf({ scores }: Duration) {
  const out: Partial<Record<keyof typeof SCORES, number>> = {};
  for (const [field, attribute] of Object.entries(SCORES)) {
    const score = decimal(scores[attribute]);
    if (score !== undefined && score >= 0 && score <= 100)
      out[field as keyof typeof SCORES] = score;
  }
  return out;
}

export function createTravelTimeReadingsParser(
  sourceId: string,
  table: TravelTimeRoutes,
  ctx: TravelTimeContext,
): TravelTimeReadingsParser {
  const { routes, unread } = table;
  // The table still lists a route it describes in a way nobody can read.
  for (const [id, why] of unread)
    if (why === "unusable") keepStored(sourceId, sourceRecordId("feature", sourceId, id));
  const fetchedAt = Date.parse(ctx.now);
  const readings = new Map<string, TravelTimeReading>();
  /** Routes the document states something about that the parser understood. */
  const understood = new Set<string>();
  let inPublication = false;
  let published: number | undefined;
  let referenced = false;
  let site: OpenReading | undefined;
  let value: Duration | undefined;

  /** The minute before the publication: when a route without a usable clock had no time. */
  const publishedPeriod = (): TravelTimeReading => {
    if (published === undefined) throw new Error("travel times: no publicationTime");
    const end = Math.floor(published / PERIOD_MS) * PERIOD_MS;
    return { start: end - PERIOD_MS, end };
  };

  const readingOf = (
    done: OpenReading,
    route: TravelTimeRoute,
  ): TravelTimeReading | RecordSkipReason => {
    const [dataType] = done.dataTypes;
    const [method] = done.methods;
    if (done.dataTypes.length === 1 && dataType !== "TravelTimeData") return "unknown_type";
    if (done.methods.length <= 1 && method !== TRAVEL_TIME_METHOD) return "unknown_type";
    const [travelTime, ...otherTimes] = done.travelTimes;
    const start = done.times.length === 1 ? zonedTime(done.times[0]) : undefined;
    if (
      done.overridden ||
      done.dataTypes.length !== 1 ||
      done.methods.length !== 1 ||
      done.indexes.length !== 1 ||
      done.indexes[0] !== route.index ||
      travelTime === undefined ||
      otherTimes.length > 0 ||
      done.expected.length > 1 ||
      ![travelTime, ...done.expected].every(isCoherent) ||
      start === undefined ||
      start % PERIOD_MS !== 0 ||
      // A reading from the future would stay the latest one until its time came.
      start + PERIOD_MS > fetchedAt + CLOCK_SKEW_MS
    )
      return "malformed";
    const period = { start, end: start + PERIOD_MS };
    // The error flag and the duration are independent: some faulty values are positive.
    if (isFaulty(travelTime)) return { ...period, dataError: true };
    // -1 is a route with too little data or no traffic, which is no fault of the document.
    const durationSec = secondsOf(travelTime);
    if (durationSec === undefined) return period;
    const expectedSec = secondsOf(done.expected[0]);
    return {
      ...period,
      time: {
        durationSec,
        ...(expectedSec !== undefined ? { expectedSec } : {}),
        ...scoresOf(travelTime),
      },
    };
  };

  const finish = (done: OpenReading) => {
    const [reference, ...others] = done.references;
    const id = others.length === 0 ? reference?.id : undefined;
    if (id === undefined) return countSkipped(sourceId, "malformed");
    const route = routes.get(id);
    if (route === undefined) {
      if (unread.get(id) === "unusable") countSkipped(sourceId, "malformed");
      // A route the table does not define yet. Those measured another way are not read at all.
      else if (!unread.has(id) && done.methods.includes(TRAVEL_TIME_METHOD)) {
        ctx.tableOutdated?.();
        countSkipped(sourceId, "no_geometry");
      }
      return;
    }
    if (readings.has(id)) {
      // Two statements of one minute: neither can be told to be the right one.
      countSkipped(sourceId, "malformed");
      understood.delete(id);
      readings.set(id, publishedPeriod());
      return;
    }
    if (reference?.version !== route.version) {
      ctx.tableOutdated?.();
      countSkipped(sourceId, "no_geometry");
      understood.add(id);
      readings.set(id, publishedPeriod());
      return;
    }
    const reading = readingOf(done, route);
    if (typeof reading === "string") {
      countSkipped(sourceId, reading);
      readings.set(id, publishedPeriod());
      return;
    }
    understood.add(id);
    readings.set(id, reading);
  };

  const publication = { type: "MeasuredDataPublication", records: new Set(["siteMeasurements"]) };
  const reader = createXmlReader(publication, {
    open(name, attributes, path) {
      if (site !== undefined && OVERRIDES.has(name)) site.overridden = true;
      switch (name) {
        case "payload":
          if (inPublication) throw new Error("travel times: more than one publication");
          requireVersion3(attributes);
          inPublication = true;
          break;
        case "measurementSiteTableReference":
          if (!inPublication || path.at(-1) !== "payload")
            throw new Error("travel times: a site table reference outside a publication");
          if (attributes["id"] !== table.tableId || attributes["version"] !== table.tableVersion) {
            ctx.tableOutdated?.();
            throw new Error("travel times: the readings refer to another site table");
          }
          referenced = true;
          break;
        case "siteMeasurements":
          if (path.at(-1) !== "payload" || !referenced)
            throw new Error("travel times: readings without a site table reference");
          if (published === undefined)
            throw new Error("travel times: readings before a publicationTime");
          site = {
            references: [],
            indexes: [],
            dataTypes: [],
            methods: [],
            travelTimes: [],
            expected: [],
            times: [],
            overridden: false,
          };
          value = undefined;
          break;
        case "measurementSiteReference": {
          const { id, version } = attributes;
          site?.references.push({
            ...(id ? { id: flattenString(id) } : {}),
            ...(version ? { version } : {}),
          });
          break;
        }
        case "physicalQuantity":
          // The outer element carries the index, the inner one of the same name its type.
          if (path.at(-1) === "siteMeasurements") site?.indexes.push(attributes["index"]);
          break;
        case "basicData":
          site?.dataTypes.push(prefixedAttribute(attributes, "type")?.split(":").at(-1));
          break;
        case "travelTime":
        case "normallyExpectedTravelTime":
          value = { seconds: [], errors: [], scores: attributes };
          (name === "travelTime" ? site?.travelTimes : site?.expected)?.push(value);
          break;
      }
    },
    close(name, text, path) {
      if (name === "publicationTime" && path.at(-1) === "payload") {
        const at = zonedTime(text);
        if (published !== undefined || at === undefined || at > fetchedAt + CLOCK_SKEW_MS)
          throw new Error("travel times: no usable publicationTime");
        published = at;
        return;
      }
      if (site === undefined) return;
      if (EXPECTED[name]?.includes(text) === false) site.overridden = true;
      switch (name) {
        case "travelTime":
        case "normallyExpectedTravelTime":
          value = undefined;
          break;
        case "duration":
          value?.seconds.push(text);
          break;
        case "dataError":
          value?.errors.push(text);
          break;
        case "travelTimeType":
          site.methods.push(text);
          break;
        case "timeValue":
          site.times.push(text);
          break;
        case "siteMeasurements":
          finish(site);
          site = undefined;
          break;
      }
    },
  });

  return {
    write: reader.write,
    close() {
      reader.end();
      if (!referenced || published === undefined)
        throw new Error("travel times: no publication of readings");
      // The publication states every route it has, so one it leaves out has no
      // time now. But a document that says nothing usable about most of them is
      // a cut-off or changed one, not a country without a travel time.
      if (2 * understood.size < routes.size)
        throw new Error(
          `travel times: usable statements about ${understood.size} of ${routes.size} routes`,
        );
      for (const id of routes.keys()) {
        if (!readings.has(id)) readings.set(id, publishedPeriod());
      }
      return readings;
    },
  };
}
