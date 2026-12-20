import { coreLog, toIsoTimestamp } from "@openconditions/core";
import {
  getXmlChild,
  getXmlChildren,
  getXmlChildText,
  parseXmlDocument,
} from "@openconditions/datex2";
import { recordSkipped } from "@openconditions/ingest-framework";
import { gddkiaClassification } from "@openconditions/model-roads";
import { dedupeRoadEvents } from "./dedupe.js";
import type { RoadEvent, RoadEventType } from "./model.js";
import type { SourceDescriptor } from "./types.js";

/**
 * Parser for Poland's GDDKiA `utrdane.xml` road-obstructions feed (CC0). A flat
 * `<utrudnienia><utr>…</utr></utrudnienia>` document, WGS84 points. The coarse
 * `typ` (U/I/W) is refined by the unambiguous boolean flags (`droga_zamknieta`,
 * `awaria_mostu`); records carry no id, so a stable one is derived from content.
 * A record with no position is counted as having no geometry, one whose
 * position does not parse as malformed, and a `typ` outside U/I/W as an
 * unknown value.
 */

/** The documented obstruction types: roadworks, other, accident. */
const TYPES = new Set(["U", "I", "W"]);

function bool(v: string | undefined): boolean {
  return v === "true" || v === "1" || v === "T";
}

function typeOf(it: { typ?: string; closed: boolean; bridge: boolean }): {
  type: RoadEventType;
  category: RoadEvent["category"];
  isPlanned: boolean;
} {
  if (it.closed) return { type: "road_closure", category: "incident", isPlanned: false };
  if (it.bridge) return { type: "hazard", category: "conditions", isPlanned: false };
  if (it.typ === "W") return { type: "accident", category: "incident", isPlanned: false };
  if (it.typ === "U") return { type: "roadworks", category: "planned", isPlanned: true };
  return { type: "other", category: "conditions", isPlanned: false };
}

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** Polish source decimals may use either separator; blank is not km zero. */
function kilometre(value: string | undefined): number | undefined {
  const text = value?.trim();
  if (!text || !/^\d+(?:[.,]\d+)?$/.test(text)) return undefined;
  const number = Number(text.replace(",", "."));
  return Number.isFinite(number) ? number : undefined;
}

export function parseGddkia(input: string | Buffer, src: SourceDescriptor): RoadEvent[] {
  let doc: ReturnType<typeof parseXmlDocument>;
  try {
    doc = parseXmlDocument(input, {
      ignoreAttributes: true,
      isArray: (n: string) => n === "utr",
    });
  } catch {
    return [];
  }
  const root = getXmlChild(doc, "utrudnienia");
  if (!root) return [];

  const out: RoadEvent[] = [];
  let skippedNoGeometry = 0;
  let malformed = 0;
  let unknownTypes = 0;
  for (const it of getXmlChildren(root, "utr")) {
    const rawLat = getXmlChildText(it, "geo_lat")?.trim();
    const rawLng = getXmlChildText(it, "geo_long")?.trim();
    if (!rawLat || !rawLng) {
      skippedNoGeometry++;
      continue;
    }
    const lat = Number(rawLat);
    const lng = Number(rawLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      malformed++;
      continue;
    }

    const typ = getXmlChildText(it, "typ");
    if (typ?.trim() && !TYPES.has(typ.trim())) unknownTypes++;
    const road = getXmlChildText(it, "nr_drogi");
    const section = getXmlChildText(it, "nazwa_odcinka");
    const text = getXmlChildText(it, "objazd");
    const bridge = bool(getXmlChildText(it, "awaria_mostu"));
    const { type, category, isPlanned } = typeOf({
      typ,
      closed: bool(getXmlChildText(it, "droga_zamknieta")),
      bridge,
    });
    const classification = gddkiaClassification(typ, bridge);
    const localId = hash(`${road ?? ""}|${getXmlChildText(it, "km") ?? ""}|${lat}|${lng}`);

    const startKm = kilometre(getXmlChildText(it, "km"));
    const lengthKm = kilometre(getXmlChildText(it, "dl"));
    // Preserve the reported distance, not a guessed end chainage: bypasses and
    // suffix sections can reset numbering within the reported affected stretch.
    const linear =
      road?.trim() && startKm !== undefined
        ? {
            system: "kilometre_post" as const,
            ref: road.trim(),
            from: startKm,
            ...(lengthKm !== undefined && Number.isFinite(lengthKm * 1000)
              ? { reportedLengthM: lengthKm * 1000 }
              : {}),
            authority: "GDDKiA",
          }
        : undefined;
    const recordTime = toIsoTimestamp(getXmlChildText(it, "data_powstania"), src.timeZone);
    out.push({
      id: `${src.id}:${localId}`,
      source: src.id,
      sourceFormat: "gddkia",
      domain: "roads",
      kind: "event",
      situation: {
        ...(classification !== undefined ? { classification } : {}),
        ...(recordTime !== undefined ? { sourceUpdatedAt: recordTime } : {}),
        ...(text ? {} : { headlineFromSource: false as const }),
      },
      type,
      subtype: typ ?? undefined,
      category,
      isPlanned,
      severity: "unknown",
      severitySource: "derived",
      status: "active",
      geometry: { type: "Point", coordinates: [lng, lat] },
      ...(linear ? { linear } : {}),
      direction: getXmlChildText(it, "kierunek") || undefined,
      roads: road ? [{ name: road, ref: road }] : [],
      headline: text || section || road || "Utrudnienie",
      description: text || undefined,
      validFrom: getXmlChildText(it, "data_powstania") ?? null,
      validTo: getXmlChildText(it, "data_likwidacji") ?? null,
      sourceRaw: it as Record<string, unknown>,
      origin: {
        kind: "feed",
        attribution: { provider: src.attribution, license: src.license, url: src.licenseUrl },
      },
      dataUpdatedAt: getXmlChildText(it, "data_powstania") ?? new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      isStale: false,
    });
  }

  if (skippedNoGeometry > 0) {
    coreLog.debug(
      `[gddkia] ${src.id}: skipped ${skippedNoGeometry} record(s) with no usable geometry`,
    );
    recordSkipped(src.id, "no_geometry", skippedNoGeometry);
  }
  recordSkipped(src.id, "malformed", malformed);
  recordSkipped(src.id, "unknown_value", unknownTypes);

  return dedupeRoadEvents(out);
}
