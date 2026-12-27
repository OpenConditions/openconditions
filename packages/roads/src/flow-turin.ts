import { coreLog } from "@openconditions/core";
import {
  getXmlChild,
  getXmlChildren,
  isXmlObject,
  parseXmlDocument,
  xmlText,
} from "@openconditions/datex2";
import { recordSkipped } from "@openconditions/ingest-framework";
import type { Point } from "geojson";
import type { FlowContext, FlowSites } from "./flow-output.js";
import { type FlowParse, type FlowReading, plausibleSpeed } from "./flow-reading.js";
import type { SourceDescriptor } from "./types.js";

function num(raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Parse the Turin 5T real-time traffic-flow feed (`opendata.5t.torino.it/get_fdt`).
 * Each `<FDT_data>` is a detector carrying inline WGS84 `lat`/`lng`, an
 * `accuracy` confidence in percent, its averaging `period` in minutes, and a
 * child `<speedflow speed=.. flow=..>` (km/h, vehicles per hour). `lcd1` is the
 * TMC location the detector sits on, which two detectors can share; its
 * `offset` along that location tells them apart. The period
 * is taken to end at the document's generation time. Detectors with no
 * confidence (`accuracy=0`, published with a placeholder `speed=0`) carry no
 * measurement this cycle and are left out. A detector without a location code,
 * a readable accuracy or a plausible speed, or with an unreadable coordinate,
 * is skipped as malformed, one without a coordinate as having no geometry. The
 * level of service is left to the baseline enrichment.
 */
export function parseTurinFlow(
  input: string | Buffer,
  src: SourceDescriptor,
  _sites: FlowSites | undefined,
  _ctx: FlowContext,
): FlowParse {
  let doc: ReturnType<typeof parseXmlDocument>;
  try {
    doc = parseXmlDocument(input, {
      removeNSPrefix: true,
      ignoreAttributes: false,
      isArray: (n) => n === "FDT_data",
    });
  } catch {
    return { readings: [], failed: true };
  }
  const wrapped = doc["traffic_data"];
  if (wrapped === "") return { readings: [] };
  const root = isXmlObject(wrapped) ? wrapped : Object.hasOwn(doc, "FDT_data") ? doc : undefined;
  if (!root) return { readings: [], failed: true };

  const genTime = xmlText(root["@_generation_time"]);
  const readings: FlowReading[] = [];
  for (const fdt of getXmlChildren(root, "FDT_data")) {
    try {
      const lcd = xmlText(fdt["@_lcd1"]);
      if (!lcd) {
        recordSkipped(src.id, "malformed");
        continue;
      }
      const offset = xmlText(fdt["@_offset"]);
      const id = offset ? `${lcd}-${offset}` : lcd;
      const accuracy = num(xmlText(fdt["@_accuracy"]));
      if (accuracy == null) {
        recordSkipped(src.id, "malformed");
        continue;
      }
      if (accuracy <= 0) continue; // no confident measurement this cycle
      const rawLon = xmlText(fdt["@_lng"]);
      const rawLat = xmlText(fdt["@_lat"]);
      const lon = num(rawLon);
      const lat = num(rawLat);
      if (lon == null || lat == null) {
        recordSkipped(src.id, !rawLon && !rawLat ? "no_geometry" : "malformed");
        continue;
      }

      const sf = getXmlChild(fdt, "speedflow");
      const speedKph = num(xmlText(sf?.["@_speed"]));
      if (!plausibleSpeed(speedKph)) {
        recordSkipped(src.id, "malformed");
        continue;
      }
      const flow = num(xmlText(sf?.["@_flow"]));
      const periodMin = num(xmlText(fdt["@_period"]));

      const geometry: Point = { type: "Point", coordinates: [lon, lat] };
      const direction = xmlText(fdt["@_direction"]);
      const name = xmlText(fdt["@_Road_name"]);
      readings.push({
        site: id,
        geometry,
        ...(genTime !== undefined ? { at: genTime } : {}),
        ...(periodMin !== undefined && periodMin > 0 ? { periodSec: periodMin * 60 } : {}),
        los: "unknown",
        speedKph,
        confidence: Math.min(accuracy, 100) / 100,
        ...(flow !== undefined && flow >= 0 ? { volume: flow } : {}),
        ...(direction ? { direction } : {}),
        ...(name ? { name, nameLang: "it" } : {}),
      });
    } catch (err) {
      coreLog.warn("[turin-flow] skipped malformed FDT_data:", err);
      recordSkipped(src.id, "malformed");
    }
  }

  return { readings };
}
