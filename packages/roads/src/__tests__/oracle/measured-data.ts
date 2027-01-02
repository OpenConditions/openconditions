/**
 * The reference the native `roads/datex2-measured` importer is held to: the
 * same document read in TypeScript, for tests alone.
 *
 * Streaming parser for a DATEX II MeasuredDataPublication — the recurring
 * traffic-speed/flow feed that pairs with a MeasurementSiteTablePublication.
 *
 * The production NDW v3 measurements feed is ~70 MB uncompressed and is fetched
 * every ~60 s; parsing it into a full DOM balloons to several hundred MB and
 * OOMs a memory-capped ingest. This parser scans the document with a
 * streaming SAX reader instead: peak memory is the output readings plus a
 * small per-site accumulator, regardless of input size. A whole buffered
 * document goes through the same scanner ({@link parseDatexMeasuredData}), so
 * the two paths cannot drift apart.
 *
 * Every `measuredValue` (v1/v2) or `physicalQuantity` (v3) index is kept: speeds, flow rates and
 * occupancies, each as a channel reading carrying the lane, vehicle class and
 * period the site table states for that index. The site speed is the mean of
 * the speed indexes weighted by `numberOfInputValuesUsed`, the site volume
 * the sum of the all-vehicle flow indexes, the site occupancy the mean of the
 * occupancy indexes.
 *
 * Geometry per site, in priority order: an inline `locationReference`
 * `gml:posList` on a measurement, then the site table entry joined by
 * `measurementSiteReference id` (the NDW layout).
 *
 * What a document carries that the parser leaves unread is counted per
 * source. A site with no geometry (none inline, and none in a site table
 * holding its revision) is skipped as having none; a site whose every value is
 * of a `BasicData` type the reading has no place for (travel times,
 * headways, weather) as an unknown type; one whose only value is a traffic
 * status no level of service reads as malformed. A kept site's values of such
 * types, and such a status, are unknown values. A document of a DATEX model
 * version the parser was not written for has every site skipped.
 */

import { flattenString, parseLatLonList, stripXmlNamespace } from "@openconditions/datex2";
import { countSkipped, type RecordSkipReason } from "@openconditions/ingest-framework/importer";
import { OCCUPANCY, SPEED, VOLUME } from "@openconditions/road-network";
import type { LineString } from "geojson";
import { SaxesParser } from "saxes";
import { Namespaces, requireDatex, type XmlAttributes } from "../../datex-document.js";
import type { TimePosition } from "../../feed-schema.js";
import type { FlowContext, FlowSites } from "../../flow-output.js";
import {
  type ChannelReading,
  type ChannelSpec,
  type FlowParse,
  type FlowReading,
  laneIndex,
  mean,
  measuredReading,
  plausibleSpeed,
  siteSpeed,
  siteVolume,
  unreadStatus,
} from "../../flow-reading.js";
import type { SourceDescriptor } from "../../types.js";

/** Incremental, streaming DATEX MeasuredData parser. */
export interface MeasuredDataParser {
  /** Feed a chunk of decoded XML text. Chunks may split mid-element. */
  write(chunk: string): void;
  /**
   * Finalise parsing and return the accumulated readings, and whether the
   * table lacks a site that only it could place, or has another revision.
   */
  close(): FlowParse & { tableOutdated: boolean };
}

/** What one indexed measured value / physical quantity of the open site carried. */
interface ValueState {
  key: string;
  speed?: number;
  /** `numberOfInputValuesUsed`, when the feed publishes it. */
  count?: number;
  speedError: boolean;
  flow?: number;
  flowError: boolean;
  occupancy?: number;
  occupancyError: boolean;
  periodSec?: number;
  /** The streams the index carries, whether or not their value counts this interval. */
  streams: Set<string>;
  /** The `BasicData` type of the index, when it is one the reading has no place for. */
  unreadType?: string;
}

/** Per-site accumulator; the surrounding subtree streams past and is discarded. */
interface SiteState {
  siteId?: string;
  siteVersion?: string;
  timeDefault?: string;
  /** Where in its period the document says `timeDefault` lies. */
  timePosition?: TimePosition;
  obsTime?: string;
  trafficStatus?: string;
  freeFlowKph?: number;
  posListCoords: [number, number][];
  values: Map<string, ValueState>;
}

type TextTarget =
  | "avgspeed"
  | "avgspeedDirect"
  | "freeflow"
  | "flowRate"
  | "flowDirect"
  | "occupancy"
  | "period"
  | "trafficStatus"
  | "timeDefault"
  | "timeValue"
  | "timeMeaning"
  | "obsTime"
  | "dataError"
  | "posList"
  | "siteRef"
  | null;

const num = (raw: string) => (raw.trim() === "" ? Number.NaN : Number(raw.trim()));

/**
 * The `BasicData` types whose values a site reading carries: speeds, flows,
 * occupancy (a `TrafficConcentration`) and the traffic status.
 */
const READ_BASIC_DATA = new Set([
  "TrafficSpeed",
  "TrafficFlow",
  "TrafficConcentration",
  "TrafficStatus",
]);

/** The DATEX `TimeMeaningEnum` as positions; `_extended` says nothing a reading can use. */
const DATEX_TIME_POSITIONS: ReadonlyMap<string, TimePosition> = new Map([
  ["beginTime", "start"],
  ["middleTime", "middle"],
  ["endTime", "end"],
]);

/** DATEX model versions the parser reads: v1 element names are read as well. */
const READ_MODEL_VERSIONS = new Set([1, 2, 3]);

/** An element's `xsi:type` without its prefix, if it declares one. */
function xsiType(attrs: Record<string, string>): string | undefined {
  for (const [name, value] of Object.entries(attrs)) {
    if (stripXmlNamespace(name) === "type" && name !== "type") return stripXmlNamespace(value);
  }
  return undefined;
}

/**
 * Creates a streaming DATEX MeasuredData parser. The returned object accepts
 * decoded XML in arbitrary chunks (which may split mid-element) and, on
 * `close()`, returns the readings. A SAX error stops further accumulation, and
 * `close()` throws after one or where the document held no publication.
 */
export function createMeasuredDataParser(
  src: SourceDescriptor,
  sites: FlowSites | undefined,
): MeasuredDataParser {
  const readings: FlowReading[] = [];

  const stack: string[] = [];
  let site: SiteState | null = null;
  // The indexed value open, and the stack depth of the outer wrapper that opened it.
  let current: ValueState | null = null;
  let currentDepth = -1;
  let ordinal = 0;
  let textTarget: TextTarget = null;
  let textBuffer = "";
  let parseError = false;
  // Did the document ever contain the DATEX publication, however few records it held.
  let sawPublication = false;
  // A document of a model version the parser does not read has its sites counted, not read.
  let unsupportedVersion = false;
  let tableOutdated = false;

  // Tag names arrive verbatim (e.g. `gml:posList`) and are normalised with stripXmlNamespace.
  const namespaces = new Namespaces();
  const parser = new SaxesParser({ position: false });

  // Entity-bomb safety: a feed shipping a DOCTYPE/internal subset is rejected.
  parser.on("doctype", () => {
    throw new Error("XML DOCTYPE/entity declarations are not allowed");
  });
  parser.on("error", () => {
    parseError = true;
  });

  const capture = (target: TextTarget) => {
    textTarget = target;
    textBuffer = "";
  };

  const valueFor = (currentSite: SiteState, key: string): ValueState => {
    let v = currentSite.values.get(key);
    if (v === undefined) {
      v = { key, speedError: false, flowError: false, occupancyError: false, streams: new Set() };
      currentSite.values.set(key, v);
    }
    return v;
  };

  parser.on("opentag", (tag) => {
    const uri = namespaces.open(tag.name, tag.attributes as XmlAttributes);
    const local = stripXmlNamespace(tag.name);
    stack.push(local);

    if (site == null) {
      const declared = (tag.attributes as Record<string, string>)["modelBaseVersion"];
      if (declared !== undefined && !READ_MODEL_VERSIONS.has(Number.parseInt(declared, 10))) {
        unsupportedVersion = true;
      }
    }

    if (local === "siteMeasurements") {
      // A publisher may leave the namespace out, but not mean another vocabulary's.
      if (uri !== undefined) requireDatex(local, uri);
      sawPublication = true;
      site = { posListCoords: [], values: new Map() };
      current = null;
      ordinal = 0;
      capture(null);
      return;
    }
    if (site == null) return;
    // Only a v1/v2 measurementTimeDefault is the time itself. One with
    // children (v3) has its time in timeValue, beside a timeMeaning and a period.
    if (textTarget === "timeDefault") capture(null);

    const attrs = tag.attributes as Record<string, string>;
    switch (local) {
      case "measurementSiteReference": {
        // Flattened: the id outlives the chunk it came from. Some DATEX v1
        // feeds carry it as text rather than an attribute.
        const ref = attrs["id"];
        if (ref !== undefined) site.siteId ??= flattenString(ref);
        else capture("siteRef");
        if (attrs["version"] !== undefined) site.siteVersion = flattenString(attrs["version"]);
        break;
      }
      case "measuredValue":
      case "physicalQuantity": {
        const index = attrs["index"];
        if (index != null) {
          current = valueFor(site, flattenString(index));
          currentDepth = stack.length;
        } else if (current == null) {
          ordinal += 1;
          current = valueFor(site, String(ordinal));
          currentDepth = stack.length;
        }
        break;
      }
      case "basicData":
      case "basicDataValue": {
        const type = xsiType(attrs);
        if (current != null && type !== undefined && !READ_BASIC_DATA.has(type)) {
          current.unreadType = type;
        }
        break;
      }
      case "averageVehicleSpeed": {
        if (current == null) break;
        // An absent count is "not published", not zero: only a count stated
        // as <= 0 ("no vehicles this interval") rejects the speed.
        const rawCount = attrs["numberOfInputValuesUsed"];
        current.streams.add(SPEED);
        current.count = rawCount != null ? Number(rawCount) || 0 : undefined;
        current.speed = undefined;
        current.speedError = false;
        // Some DATEX v1 feeds put the speed as this element's text rather than a nested <speed>.
        capture("avgspeedDirect");
        break;
      }
      case "speed": {
        const parent = stack[stack.length - 2];
        if (parent === "averageVehicleSpeed") capture("avgspeed");
        else if (parent === "freeFlowSpeed") capture("freeflow");
        break;
      }
      case "vehicleFlow":
        // DATEX v1 states the rate as this element's text, v2 nests a <vehicleFlowRate>.
        current?.streams.add(VOLUME);
        capture("flowDirect");
        break;
      case "vehicleFlowRate":
        capture("flowRate");
        break;
      case "occupancy":
        if (current != null) {
          current.occupancy = undefined;
          current.occupancyError = false;
        }
        break;
      case "percentage":
        if (stack[stack.length - 2] === "occupancy") {
          current?.streams.add(OCCUPANCY);
          capture("occupancy");
        }
        break;
      case "measurementOrCalculationPeriod":
        capture("period");
        break;
      case "dataError":
        capture("dataError");
        break;
      case "trafficStatus":
      case "trafficStatusValue":
        capture("trafficStatus");
        break;
      case "measurementTimeDefault":
        site.timeDefault = "";
        site.timePosition = undefined;
        capture("timeDefault");
        break;
      case "timeValue":
      case "timeMeaning":
        // A single value's measurementOrCalculationTime has both as well.
        if (stack[stack.length - 2] === "measurementTimeDefault") capture(local);
        break;
      case "observationTime":
        capture("obsTime");
        break;
      case "posList":
        capture("posList");
        break;
    }
  });

  parser.on("text", (t) => {
    if (textTarget != null) textBuffer += t;
  });
  parser.on("cdata", (t) => {
    if (textTarget != null) textBuffer += t;
  });

  parser.on("closetag", (tag) => {
    const local = stripXmlNamespace(tag.name);

    if (site != null) {
      switch (local) {
        case "speed": {
          const v = num(textBuffer);
          if (textTarget === "avgspeed" && current != null) {
            // Negative speeds are no-data sentinels (NDW's -1); speeds at or
            // above the glitch bound are sensor faults. A genuine 0 survives
            // and is gated on the input count instead.
            current.speed = plausibleSpeed(v) ? v : undefined;
          } else if (textTarget === "freeflow" && Number.isFinite(v) && v > 0) {
            site.freeFlowKph ??= v;
          }
          textTarget = null;
          break;
        }
        case "averageVehicleSpeed":
          if (current != null && current.speed == null && textTarget === "avgspeedDirect") {
            const v = num(textBuffer);
            current.speed = plausibleSpeed(v) ? v : undefined;
          }
          if (textTarget === "avgspeedDirect") textTarget = null;
          break;
        case "vehicleFlowRate": {
          const v = num(textBuffer);
          if (current != null && Number.isFinite(v) && v >= 0) current.flow = v;
          textTarget = null;
          break;
        }
        case "vehicleFlow": {
          if (textTarget === "flowDirect") {
            const v = num(textBuffer);
            if (current != null && current.flow == null && Number.isFinite(v) && v >= 0) {
              current.flow = v;
            }
            textTarget = null;
          }
          break;
        }
        case "percentage": {
          const v = num(textBuffer);
          if (
            textTarget === "occupancy" &&
            current != null &&
            Number.isFinite(v) &&
            v >= 0 &&
            v <= 100
          ) {
            current.occupancy = v;
          }
          textTarget = null;
          break;
        }
        case "measurementOrCalculationPeriod": {
          const v = num(textBuffer);
          if (current != null && Number.isFinite(v) && v > 0) current.periodSec = v;
          textTarget = null;
          break;
        }
        case "dataError":
          if (current != null && (textBuffer.trim() === "true" || textBuffer.trim() === "1")) {
            const parent = stack[stack.length - 2];
            if (parent === "vehicleFlow") current.flowError = true;
            else if (parent === "occupancy") current.occupancyError = true;
            else if (parent === "averageVehicleSpeed") current.speedError = true;
          }
          textTarget = null;
          break;
        case "measurementSiteReference":
          if (textTarget === "siteRef") {
            const t = textBuffer.trim();
            if (t) site.siteId ??= flattenString(t);
            textTarget = null;
          }
          break;
        case "trafficStatus":
        case "trafficStatusValue": {
          const t = textBuffer.trim();
          if (t) site.trafficStatus ??= flattenString(t);
          textTarget = null;
          break;
        }
        case "measurementTimeDefault":
        case "timeValue":
          if (textTarget === "timeDefault" || textTarget === "timeValue") {
            site.timeDefault = flattenString(textBuffer.trim());
            textTarget = null;
          }
          break;
        case "timeMeaning":
          if (textTarget === "timeMeaning") {
            site.timePosition = DATEX_TIME_POSITIONS.get(textBuffer.trim());
            textTarget = null;
          }
          break;
        case "observationTime":
          site.obsTime = flattenString(textBuffer.trim());
          textTarget = null;
          break;
        case "posList": {
          for (const point of parseLatLonList(textBuffer)) site.posListCoords.push(point);
          textTarget = null;
          break;
        }
        case "measuredValue":
        case "physicalQuantity":
          if (stack.length === currentDepth) {
            current = null;
            currentDepth = -1;
          }
          break;
        case "siteMeasurements": {
          const result = unsupportedVersion
            ? ({ skipped: "unsupported_version" } as const)
            : siteReading(site, readings.length, src, sites);
          if (result && "skipped" in result) {
            countSkipped(src.id, result.skipped);
            tableOutdated ||=
              result.skipped === "no_geometry" && sites !== undefined && site.siteId !== undefined;
          } else if (result) {
            readings.push(result.reading);
            countSkipped(src.id, "unknown_value", result.unreadValues);
          }
          site = null;
          current = null;
          textTarget = null;
          break;
        }
      }
    }

    stack.pop();
    namespaces.close();
  });

  return {
    write(chunk: string): void {
      if (parseError) return;
      try {
        parser.write(chunk);
      } catch {
        parseError = true;
      }
    },
    close() {
      if (!parseError) {
        try {
          parser.close();
        } catch {
          parseError = true;
        }
      }
      // A SAX error, or a document that never entered the publication (an
      // error page or a wrong-shape body), is a hard failure, never "no readings".
      if (parseError || !sawPublication)
        throw new Error("streaming parse failed (partial/truncated document)");
      return { readings, tableOutdated };
    },
  };
}

/**
 * One closed `siteMeasurements` as a site reading with the count of values
 * it left unread, why it was skipped, or null when it has nothing to say.
 */
function siteReading(
  site: SiteState,
  position: number,
  src: SourceDescriptor,
  sites: FlowSites | undefined,
): { reading: FlowReading; unreadValues: number } | { skipped: RecordSkipReason } | null {
  const siteId = site.siteId ?? `site-${position + 1}`;
  const meta = site.siteId !== undefined ? sites?.get(site.siteId) : undefined;
  // V3 keeps the table version at "latest" and revises individual sites. An
  // index can change meaning between revisions; never borrow stale metadata,
  // so a site the table holds in another revision has no placement.
  if (meta?.version !== undefined && meta.version !== site.siteVersion) {
    return { skipped: "no_geometry" };
  }
  const specOf = (key: string, property: string): ChannelSpec => {
    const declared = meta?.channels?.get(key);
    const lane = laneIndex(declared?.lane, src, meta?.laneCount);
    return {
      key,
      property: declared?.property ?? property,
      ...(lane !== undefined ? { lane } : {}),
      ...(declared?.vehicleClass !== undefined ? { vehicleClass: declared.vehicleClass } : {}),
    };
  };

  const speeds: { speed: number; count?: number; vehicleClass?: string }[] = [];
  const flows: { rate: number; vehicleClass?: string }[] = [];
  const occupancies: number[] = [];
  const channels: ChannelReading[] = [];
  const periods = new Set<number | undefined>();
  for (const v of site.values.values()) {
    const periodSec = meta?.channels?.get(v.key)?.periodSec ?? v.periodSec;
    const period = periodSec !== undefined ? { periodSec } : {};
    if (v.speed !== undefined && !v.speedError && (v.count === undefined || v.count > 0)) {
      const spec = specOf(v.key, SPEED);
      speeds.push({
        speed: v.speed,
        ...(v.count !== undefined ? { count: v.count } : {}),
        ...(spec.vehicleClass !== undefined ? { vehicleClass: spec.vehicleClass } : {}),
      });
      channels.push({
        ...spec,
        value: v.speed,
        ...period,
        ...(v.count !== undefined ? { sampleCount: v.count } : {}),
      });
      periods.add(periodSec);
    }
    if (v.flow !== undefined && !v.flowError) {
      const spec = specOf(v.key, VOLUME);
      flows.push({
        rate: v.flow,
        ...(spec.vehicleClass !== undefined ? { vehicleClass: spec.vehicleClass } : {}),
      });
      channels.push({ ...spec, value: v.flow, ...period });
      periods.add(periodSec);
    }
    if (v.occupancy !== undefined && !v.occupancyError) {
      occupancies.push(v.occupancy);
      channels.push({ ...specOf(v.key, OCCUPANCY), value: v.occupancy, ...period });
      periods.add(periodSec);
    }
  }

  const declaredChannels: ChannelSpec[] = [];
  for (const [key, declared] of meta?.channels ?? []) {
    if (declared.property !== undefined) declaredChannels.push(specOf(key, declared.property));
  }
  // A site of one stream says it all at site level; channels are kept when
  // the site table declares them or the site reports several streams.
  const keepChannels = declaredChannels.length > 0 || site.values.size > 1;
  // Every stream the document carries is a channel of the site, also one
  // whose value does not count this interval (no vehicles at night): the
  // site stays the same feature from poll to poll.
  if (keepChannels) {
    for (const v of site.values.values()) {
      for (const property of v.streams) declaredChannels.push(specOf(v.key, property));
    }
  }

  const speed = siteSpeed(speeds);
  const volume = siteVolume(flows);
  const occupancy = mean(occupancies);
  const [period] = periods.size === 1 ? [...periods] : [undefined];
  const geometry: FlowReading["geometry"] | undefined =
    site.posListCoords.length >= 2
      ? ({ type: "LineString", coordinates: site.posListCoords } satisfies LineString)
      : meta?.geometry;
  const at = site.timeDefault ?? site.obsTime;
  const timePosition =
    site.timeDefault !== undefined ? (site.timePosition ?? src.measurementTimePosition) : undefined;
  if (!geometry) return { skipped: "no_geometry" };
  const unreadTypes = [...site.values.values()].filter((v) => v.unreadType !== undefined).length;
  const statusUnread = unreadStatus(site.trafficStatus);

  const reading = measuredReading({
    site: siteId,
    geometry,
    ...(at !== undefined ? { at } : {}),
    ...(timePosition !== undefined ? { timePosition } : {}),
    ...(period !== undefined ? { periodSec: period } : {}),
    ...(speed !== undefined ? { speedKph: speed.speedKph } : {}),
    ...(speed?.sampleCount !== undefined ? { sampleCount: speed.sampleCount } : {}),
    ...(site.trafficStatus !== undefined ? { trafficStatus: site.trafficStatus } : {}),
    ...(site.freeFlowKph !== undefined ? { freeFlowKph: site.freeFlowKph } : {}),
    ...(volume !== undefined ? { volume } : {}),
    ...(occupancy !== undefined ? { occupancy } : {}),
    ...(keepChannels && channels.length > 0 ? { channels } : {}),
    ...(declaredChannels.length > 0 ? { declaredChannels } : {}),
    ...(meta?.road && { road: meta.road }),
    ...(meta?.bearingDeg !== undefined &&
      geometry?.type === "Point" && {
        directionRef: { basis: "bearing", value: "unknown", bearingDeg: meta.bearingDeg },
      }),
    ...(meta?.name !== undefined ? { name: meta.name } : {}),
    ...(meta?.nameLang !== undefined ? { nameLang: meta.nameLang } : {}),
    ...(meta?.laneCount !== undefined ? { laneCount: meta.laneCount } : {}),
    ...(meta?.equipment !== undefined ? { equipment: meta.equipment } : {}),
  });
  if (reading) return { reading, unreadValues: unreadTypes + (statusUnread ? 1 : 0) };
  if (unreadTypes > 0) return { skipped: "unknown_type" };
  return statusUnread ? { skipped: "malformed" } : null;
}

/**
 * A whole DATEX II MeasuredDataPublication, read by the streaming scanner in
 * one write.
 */
export function parseDatexMeasuredData(
  input: string | Buffer,
  src: SourceDescriptor,
  sites: FlowSites | undefined,
  _ctx: FlowContext,
): FlowParse {
  const parser = createMeasuredDataParser(src, sites);
  parser.write(Buffer.isBuffer(input) ? input.toString("utf8") : input);
  return parser.close();
}
