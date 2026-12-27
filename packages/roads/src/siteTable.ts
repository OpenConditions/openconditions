/**
 * Streaming parser for a DATEX II MeasurementSiteTablePublication — the static
 * site registry that pairs with a MeasuredDataPublication. Many real feeds
 * (notably NDW) ship measurements in one document keyed only by a site id, and
 * the geometry for those sites in a separate, slowly-changing table document.
 * This parser turns that table into the site metadata the measured-data parser
 * joins against: geometry, name, lane count, equipment, and per measured-value
 * index the lane, vehicle class, period and value type.
 *
 * The table document is large — NDW v3's is ~147 MB uncompressed — so it is parsed
 * with a streaming SAX scanner rather than a full DOM. Memory is bounded to the
 * output Map plus a few small per-record accumulators, regardless
 * of input size: at no point is the whole document, or even a whole record's
 * subtree, materialised.
 *
 * NDW sites are point loop-detectors carrying a `measurementSiteLocation`
 * with either an `xsi:type="Point"` (a single `locationForDisplay` lat/lon) or
 * an `xsi:type="ItineraryByIndexedLocations"` wrapping a `Linear` location
 * (start/end `pointCoordinates`). Records with no resolvable location are
 * skipped. A `posList` (gml linear) wins over a coordinate pair, which wins over
 * a display point — the same priority the DOM parser used.
 */
import { flattenString, stripXmlNamespace } from "@openconditions/datex2";
import type { LineString, Point } from "geojson";
import { SaxesParser } from "saxes";
import type { FlowChannel, FlowSite, FlowSites } from "./flow-output.js";
import { datexLaneNumber, datexValueProperty, datexVehicleClass } from "./flow-reading.js";

/** Geometry shapes a measurement site can resolve to. */
type SiteGeometry = Point | LineString;

/** Incremental, streaming site-table parser. */
export interface SiteTableParser {
  /** Feed a chunk of decoded XML text. Chunks may split mid-element. */
  write(chunk: string): void;
  /** Finalise parsing and return the sites by id. */
  close(): FlowSites;
}

/**
 * A free-text equipment description (DATEX `measurementEquipmentTypeUsed`,
 * in whatever language the publisher writes) as a `measurement_site`
 * equipment value; undefined when it names none.
 */
export function equipmentOf(raw: string | undefined): string | undefined {
  const t = raw?.toLowerCase() ?? "";
  if (/\b(lus|loop|schleife|induct|induktion)/.test(t)) return "loop";
  if (/radar/.test(t)) return "radar";
  if (/anpr|kenteken|license plate|numberplate/.test(t)) return "anpr";
  if (/bluetooth|wifi/.test(t)) return "bluetooth";
  if (/camera|video|kamera/.test(t)) return "camera";
  if (/fcd|probe|floating/.test(t)) return "probe";
  return undefined;
}

/**
 * Channels repeat the same few lane/class/period combinations across a whole
 * table: one shared object per combination keeps the large NDW table small.
 */
function internChannel(cache: Map<string, FlowChannel>, channel: FlowChannel): FlowChannel {
  const key = `${channel.lane}|${channel.vehicleClass}|${channel.periodSec}|${channel.property}`;
  const known = cache.get(key);
  if (known !== undefined) return known;
  const frozen = Object.freeze({ ...channel });
  cache.set(key, frozen);
  return frozen;
}

function finiteOrNaN(raw: string | undefined): number {
  return raw != null && raw.trim() !== "" ? Number(raw) : NaN;
}

/**
 * Per-record accumulator for the streaming state machine. Only the small set of
 * lat/lon values and the current text-capture target are held; the surrounding
 * subtree is discarded as it streams past.
 */
interface RecordState {
  id?: string;
  version?: string;
  // Display point (lowest priority).
  displayLat?: number;
  displayLon?: number;
  // Coordinate-pair endpoints (middle priority).
  startLat?: number;
  startLon?: number;
  endLat?: number;
  endLon?: number;
  // posList linear coordinates (highest priority): [lon, lat] pairs.
  posListCoords: [number, number][];
  name?: string;
  nameLang?: string;
  laneCount?: number;
  equipment?: string;
  channels?: Map<string, FlowChannel>;
  // The measurementSpecificCharacteristics index being read.
  characteristic?: {
    index: string;
    lane?: number;
    vehicleClass?: string;
    periodSec?: number;
    property?: string;
  };
}

function freshRecord(id: string | undefined): RecordState {
  return { ...(id != null ? { id } : {}), posListCoords: [] };
}

/**
 * Resolve a finished record's geometry, preferring a `posList` LineString, then
 * a start/end coordinate-pair LineString, then a display Point. Returns null
 * when nothing resolves.
 */
function geometryForRecord(r: RecordState): SiteGeometry | null {
  if (r.posListCoords.length >= 2) {
    return { type: "LineString", coordinates: r.posListCoords };
  }

  if (
    r.startLat !== undefined &&
    r.startLon !== undefined &&
    r.endLat !== undefined &&
    r.endLon !== undefined &&
    Number.isFinite(r.startLat) &&
    Number.isFinite(r.startLon) &&
    Number.isFinite(r.endLat) &&
    Number.isFinite(r.endLon)
  ) {
    return {
      type: "LineString",
      coordinates: [
        [r.startLon, r.startLat],
        [r.endLon, r.endLat],
      ],
    };
  }

  if (
    r.displayLat !== undefined &&
    r.displayLon !== undefined &&
    Number.isFinite(r.displayLat) &&
    Number.isFinite(r.displayLon)
  ) {
    return { type: "Point", coordinates: [r.displayLon, r.displayLat] };
  }

  return null;
}

/**
 * Creates a streaming DATEX site-table parser. The returned object accepts
 * decoded XML in arbitrary chunks (which may split mid-element) and, on
 * `close()`, returns an id→Geometry map. Malformed input is tolerated: a SAX
 * error stops further accumulation and `close()` returns whatever resolved
 * before the error rather than throwing.
 *
 * The scanner tracks only the local names on a small stack and the lat/lon
 * fields of the record currently open, so peak memory is the output Map plus a
 * constant-ish per-record overhead — never a DOM.
 */
export function createSiteTableParser(): SiteTableParser {
  const map = new Map<string, FlowSite>();
  const channelCache = new Map<string, FlowChannel>();

  // Stack of stripped local element names, used to know where text belongs.
  const stack: string[] = [];
  let record: RecordState | null = null;
  // Which coordinate-pair endpoint we are inside (start/end), if any.
  let endpoint: "start" | "end" | null = null;
  // The lat/lon leaf we are currently capturing text into.
  let textTarget:
    | "latitude"
    | "longitude"
    | "posList"
    | "name"
    | "lanes"
    | "equipment"
    | "period"
    | "lane"
    | "valueType"
    | "vehicleType"
    | null = null;
  let nameLang: string | undefined;
  let textBuffer = "";
  let failed = false;

  // No namespace resolution (xmlns defaults to false): tag names arrive verbatim
  // (e.g. `gml:posList`), which we normalise with stripXmlNamespace. This also
  // means saxes never errors on prefixes bound by xmlns attributes we ignore.
  // Not a fragment parser: the table is a complete document (it carries an XML
  // declaration), and fragment mode rejects that declaration when it straddles a
  // chunk boundary. Position tracking is off — pure overhead for our scan.
  const parser = new SaxesParser({
    position: false,
  });

  // Entity-bomb safety: reject any DOCTYPE/internal subset outright. saxes does
  // not expand custom (DTD-declared) entities anyway, but a feed shipping a
  // DOCTYPE is not a shape we accept.
  parser.on("doctype", () => {
    throw new Error("XML DOCTYPE/entity declarations are not allowed");
  });

  // Leave SAX errors unhandled so they abort the current write immediately.
  // The write and close guards retain the sites completed before the error.

  const flushText = (): void => {
    if (textTarget == null || record == null) {
      textBuffer = "";
      return;
    }

    if (textTarget === "name" || textTarget === "equipment") {
      const t = textBuffer.trim();
      if (t !== "") {
        if (textTarget === "name" && record.name === undefined) {
          record.name = flattenString(t);
          if (nameLang !== undefined) record.nameLang = flattenString(nameLang);
        }
        if (textTarget === "equipment") record.equipment ??= equipmentOf(t);
      }
    } else if (textTarget === "lanes") {
      const n = Number(textBuffer.trim());
      if (Number.isInteger(n) && n > 0) record.laneCount = n;
    } else if (record.characteristic !== undefined && textTarget === "period") {
      const n = Number(textBuffer.trim());
      if (Number.isFinite(n) && n > 0) record.characteristic.periodSec = n;
    } else if (record.characteristic !== undefined && textTarget === "lane") {
      const lane = datexLaneNumber(textBuffer);
      if (lane !== undefined) record.characteristic.lane = lane;
    } else if (record.characteristic !== undefined && textTarget === "valueType") {
      const property = datexValueProperty(textBuffer);
      if (property !== undefined) record.characteristic.property = property;
    } else if (record.characteristic !== undefined && textTarget === "vehicleType") {
      const vehicleClass = datexVehicleClass(textBuffer);
      if (vehicleClass !== undefined) record.characteristic.vehicleClass ??= vehicleClass;
    } else if (textTarget === "posList") {
      const nums = textBuffer.trim().split(/\s+/).map(Number);
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const lat = nums[i];
        const lon = nums[i + 1];
        if (
          lat !== undefined &&
          lon !== undefined &&
          Number.isFinite(lat) &&
          Number.isFinite(lon)
        ) {
          record.posListCoords.push([lon, lat]);
        }
      }
    } else {
      const value = finiteOrNaN(textBuffer);
      if (Number.isFinite(value)) {
        // NDW carries a point under `locationForDisplay`; some DATEX v1 feeds
        // carry it as a bare `pointCoordinates` directly under an
        // `xsi:type="Point"` location. Both are display points when not inside a
        // linear start/end endpoint (those are handled by the branches above).
        const inDisplay =
          stack.includes("locationForDisplay") || stack.includes("pointCoordinates");
        if (endpoint === "start") {
          if (textTarget === "latitude") record.startLat = value;
          else record.startLon = value;
        } else if (endpoint === "end") {
          if (textTarget === "latitude") record.endLat = value;
          else record.endLon = value;
        } else if (inDisplay) {
          if (textTarget === "latitude") record.displayLat = value;
          else record.displayLon = value;
        }
      }
    }

    textBuffer = "";
  };

  parser.on("opentag", (tag) => {
    const local = stripXmlNamespace(tag.name);
    stack.push(local);

    if (local === "measurementSiteRecord" || local === "measurementSite") {
      const attrs = tag.attributes as Record<string, string>;
      // Flatten the id: it becomes a long-lived Map key, and a sliced-string key
      // would pin the whole input chunk it came from (see flattenString).
      const id = attrs["id"];
      record = freshRecord(id != null ? flattenString(id) : undefined);
      if (local === "measurementSite") {
        const version = attrs["version"]?.trim();
        if (!version) {
          // V3's indexed metadata is usable only with a verifiable revision.
          record = null;
          return;
        }
        record.version = flattenString(version);
      }
      endpoint = null;
      textTarget = null;
      textBuffer = "";
      return;
    }

    if (record == null) return;

    const capture = (target: typeof textTarget) => {
      textTarget = target;
      textBuffer = "";
    };
    if (local === "measurementSpecificCharacteristics") {
      const index = (tag.attributes as Record<string, string>)["index"];
      if (index != null) record.characteristic = { index: flattenString(index) };
      return;
    }
    if (local === "value" && stack.includes("measurementSiteName")) {
      nameLang = (tag.attributes as Record<string, string>)["lang"];
      capture("name");
    } else if (local === "value" && stack.includes("measurementEquipmentTypeUsed")) {
      capture("equipment");
    } else if (local === "measurementSiteNumberOfLanes") capture("lanes");
    else if (record.characteristic !== undefined && local === "period") capture("period");
    else if (
      record.characteristic !== undefined &&
      (local === "specificLane" || (local === "laneNumber" && stack.includes("specificLane")))
    )
      capture("lane");
    else if (record.characteristic !== undefined && local === "specificMeasurementValueType") {
      capture("valueType");
    } else if (
      record.characteristic !== undefined &&
      local === "vehicleType" &&
      stack.includes("specificVehicleCharacteristics")
    ) {
      capture("vehicleType");
    } else if (local === "linearCoordinatesStartPoint") endpoint = "start";
    else if (local === "linearCoordinatesEndPoint") endpoint = "end";
    else if (local === "posList") {
      textTarget = "posList";
      textBuffer = "";
    } else if (local === "latitude") {
      textTarget = "latitude";
      textBuffer = "";
    } else if (local === "longitude") {
      textTarget = "longitude";
      textBuffer = "";
    }
  });

  parser.on("text", (text) => {
    if (textTarget != null) textBuffer += text;
  });

  parser.on("cdata", (text) => {
    if (textTarget != null) textBuffer += text;
  });

  parser.on("closetag", (tag) => {
    const local = stripXmlNamespace(tag.name);

    if (textTarget !== null && local !== "measurementSpecificCharacteristics") {
      flushText();
      textTarget = null;
    }
    if (local === "measurementSpecificCharacteristics" && record?.characteristic !== undefined) {
      // The outer element carries the index; the inner one of the same name closes first.
      if (stack[stack.length - 2] !== "measurementSpecificCharacteristics") {
        const { index, ...channel } = record.characteristic;
        record.channels ??= new Map();
        record.channels.set(index, internChannel(channelCache, channel));
        record.characteristic = undefined;
      }
    }

    if (local === "linearCoordinatesStartPoint" || local === "linearCoordinatesEndPoint") {
      endpoint = null;
    }

    if ((local === "measurementSiteRecord" || local === "measurementSite") && record != null) {
      const geometry = geometryForRecord(record);
      if (record.id != null && geometry != null) {
        map.set(record.id, {
          geometry,
          ...(record.version !== undefined ? { version: record.version } : {}),
          ...(record.name !== undefined ? { name: record.name } : {}),
          ...(record.nameLang !== undefined ? { nameLang: record.nameLang } : {}),
          ...(record.laneCount !== undefined ? { laneCount: record.laneCount } : {}),
          ...(record.equipment !== undefined ? { equipment: record.equipment } : {}),
          ...(record.channels !== undefined ? { channels: record.channels } : {}),
        });
      }
      record = null;
      endpoint = null;
      textTarget = null;
      textBuffer = "";
    }

    stack.pop();
  });

  return {
    write(chunk: string): void {
      if (failed) return;
      try {
        parser.write(chunk);
      } catch {
        failed = true;
      }
    },
    close(): FlowSites {
      if (!failed) {
        try {
          parser.close();
        } catch {
          failed = true;
        }
      }
      return map;
    },
  };
}

/**
 * Parse a DATEX II MeasurementSiteTablePublication into the sites keyed by
 * `measurementSiteRecord id` (v1/v2) or `measurementSite id` (v3). The id joins
 * a MeasuredDataPublication's `measurementSiteReference id`.
 *
 * This is a thin convenience over {@link createSiteTableParser} for unit tests
 * and small in-memory inputs — it shares the exact extraction logic, just
 * feeding the whole document in one write. Production callers handling the large
 * NDW table should stream chunks through `createSiteTableParser` instead.
 */
export function parseDatexSiteTable(input: string | Buffer): FlowSites {
  const str = Buffer.isBuffer(input) ? input.toString("utf8") : input;
  const parser = createSiteTableParser();
  parser.write(str);
  return parser.close();
}
