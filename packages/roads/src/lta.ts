import { readList, recordSkipped } from "@openconditions/ingest-framework/importer";
import { LTA_SITUATIONS, ltaClassification } from "@openconditions/model-roads";
import { dedupeRoadEvents } from "./dedupe.js";
import { skipEvent } from "./event-skips.js";
import { feedOrigin } from "./feed-origin.js";
import type { RoadEvent, RoadEventType } from "./model.js";
import { coarseType } from "./situation/classes.js";
import { entryOf } from "./situation/location.js";
import type { SourceDescriptor } from "./types.js";

/**
 * Parser for Singapore LTA DataMall's `TrafficIncidents` endpoint (header-key
 * auth). The response is `{ value: [{ Type, Latitude, Longitude, Message }] }`.
 * Each record is a point incident; the LTA `Type` maps to the canonical
 * taxonomy. Records carry no id, so a stable one is derived from the content.
 * A record with no position is counted as having no geometry, one that is no
 * object or whose position is not numeric as malformed, and a `Type` the
 * crosswalk does not know as an unknown value.
 */

interface LtaIncident {
  Type?: string;
  Latitude?: number;
  Longitude?: number;
  Message?: string;
}

const TYPE_MAP: Record<string, RoadEventType> = {
  accident: "accident",
  roadwork: "roadworks",
  "vehicle breakdown": "broken_down_vehicle",
  "unattended vehicle": "broken_down_vehicle",
  "heavy traffic": "congestion",
  obstacle: "obstruction",
  "road block": "road_closure",
  diversion: "detour",
  flooding: "weather",
  weather: "weather",
  "plant/animal hazards": "hazard",
  "misc.": "other",
  miscellaneous: "other",
};

/** Deterministic short id from the incident content (LTA gives no id). */
function deriveId(ev: LtaIncident): string {
  const basis = `${ev.Type ?? ""}|${ev.Latitude ?? ""}|${ev.Longitude ?? ""}|${ev.Message ?? ""}`;
  let h = 5381;
  for (let i = 0; i < basis.length; i++) h = ((h << 5) + h + basis.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export function parseLtaIncidents(input: string | Buffer, src: SourceDescriptor): RoadEvent[] {
  const incidents = readList(input, "the incident list", "value");
  const out: RoadEvent[] = [];
  let unknownTypes = 0;

  for (const raw of incidents) {
    if (raw === null || typeof raw !== "object") {
      skipEvent(src.id, "malformed");
      continue;
    }
    const ev = raw as LtaIncident;
    const lat = ev.Latitude;
    const lng = ev.Longitude;
    // Its id is made of its place as well, so one without says not which it is.
    if (lat == null || lng == null) {
      skipEvent(src.id, "no_geometry");
      continue;
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      skipEvent(src.id, "malformed");
      continue;
    }
    const rawType = (typeof ev.Type === "string" ? ev.Type : "").trim();
    if (rawType !== "" && !Object.hasOwn(LTA_SITUATIONS, rawType.toLowerCase())) unknownTypes++;
    const type = entryOf(TYPE_MAP, rawType.toLowerCase()) ?? "other";
    const classification = ltaClassification(rawType);

    out.push({
      id: `${src.id}:${deriveId(ev)}`,
      source: src.id,
      sourceFormat: "lta",
      domain: "roads",
      kind: "event",
      situation: {
        ...(classification !== undefined ? { classification } : {}),
        ...(typeof ev.Message === "string" && ev.Message
          ? {}
          : { headlineFromSource: false as const }),
      },
      ...coarseType(type),
      subtype: rawType || undefined,
      severity: "unknown",
      severitySource: "derived",
      status: "active",
      geometry: { type: "Point", coordinates: [lng as number, lat as number] },
      roads: [],
      headline:
        typeof ev.Message === "string" && ev.Message ? ev.Message : rawType || "Traffic incident",
      description: typeof ev.Message === "string" ? ev.Message : undefined,
      sourceRaw: ev as Record<string, unknown>,
      origin: feedOrigin(src),
      dataUpdatedAt: new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      isStale: false,
    });
  }

  recordSkipped(src.id, "unknown_value", unknownTypes);

  return dedupeRoadEvents(out);
}
