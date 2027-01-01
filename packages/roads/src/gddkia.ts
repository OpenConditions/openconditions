import { toIsoTimestamp } from "@openconditions/core";
import {
  getXmlChild,
  getXmlChildren,
  getXmlChildText,
  parseXmlDocument,
} from "@openconditions/datex2";
import { accountFor } from "@openconditions/ingest-framework/importer";
import { gddkiaClassification } from "@openconditions/model-roads";
import { dedupeRoadEvents } from "./dedupe.js";
import { recordEventSkips } from "./event-skips.js";
import { feedOrigin } from "./feed-origin.js";
import type { RoadEvent } from "./model.js";
import { type CoarseType, coarseType } from "./situation/classes.js";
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

function typeOf(it: { typ?: string; closed: boolean; bridge: boolean }): CoarseType {
  if (it.closed) return coarseType("road_closure");
  if (it.bridge) return coarseType("hazard");
  if (it.typ === "W") return coarseType("accident");
  if (it.typ === "U") return coarseType("roadworks");
  return coarseType("other");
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
  const doc = parseXmlDocument(input, {
    ignoreAttributes: true,
    isArray: (n: string) => n === "utr",
  });
  // The root of a list of nothing reads as an empty text.
  if (!Object.hasOwn(doc, "utrudnienia")) throw new Error("gddkia: no list of obstructions");
  accountFor(input);
  const root = getXmlChild(doc, "utrudnienia");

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
      origin: feedOrigin(src),
      dataUpdatedAt: getXmlChildText(it, "data_powstania") ?? new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      isStale: false,
    });
  }

  recordEventSkips("gddkia", src.id, skippedNoGeometry, malformed, unknownTypes);

  return dedupeRoadEvents(out);
}
