import { toIsoTimestamp } from "@openconditions/core";
import {
  getXmlChild,
  getXmlChildren,
  getXmlChildText,
  parseXmlDocument,
  type XmlObject,
} from "@openconditions/datex2";
import { accountFor, countSkipped, recordSkipped } from "@openconditions/ingest-framework/importer";
import { jcs, sha256Hex } from "@openconditions/model";
import { gddkiaClassification } from "@openconditions/model-roads";
import { skipEvent } from "./event-skips.js";
import { feedOrigin } from "./feed-origin.js";
import type { Restriction, RoadEvent } from "./model.js";
import { type CoarseType, coarseType } from "./situation/classes.js";
import type { SourceDescriptor } from "./types.js";

/**
 * Parser for Poland's GDDKiA `utrdane.xml` road-obstructions feed (CC0). A flat
 * `<utrudnienia><utr>…</utr></utrudnienia>` document, WGS84 points. The coarse
 * `typ` (U/I/W) is refined by the boolean flags: `awaria_mostu`, and
 * `droga_zamknieta`, which closes the road whatever its `typ`. A record with no
 * position is counted as having no geometry, one whose position does not parse
 * or that cannot be told from another as malformed, and a `typ` outside U/I/W as
 * an unknown value.
 */

/** The documented obstruction types: roadworks, other, accident. */
const TYPES = new Set(["U", "I", "W"]);

function bool(v: string | undefined): boolean {
  return v === "true" || v === "1" || v === "T";
}

const closes = (it: XmlObject) => bool(getXmlChildText(it, "droga_zamknieta"));

function typeOf(it: { typ?: string; closed: boolean; bridge: boolean }): CoarseType {
  if (it.closed) return coarseType("road_closure");
  if (it.bridge) return coarseType("hazard");
  if (it.typ === "W") return coarseType("accident");
  if (it.typ === "U") return coarseType("roadworks");
  return coarseType("other");
}

/** Polish source decimals may use either separator; blank is not zero. */
function decimal(value: string | undefined): number | undefined {
  const text = value?.trim();
  if (!text || !/^\d+(?:[.,]\d+)?$/.test(text)) return undefined;
  const number = Number(text.replace(",", "."));
  return Number.isFinite(number) ? number : undefined;
}

/**
 * The limits a record states for vehicles. GDDKiA documents no units. Its texts
 * repeat a width in metres ("ograniczenie szerokości do 3 m" beside `3.0`). Of
 * the weights and the clearances no record seen states any, so those go without
 * one and reach nobody's route as a limit they may not be.
 */
function restrictionsOf(it: XmlObject): Restriction[] {
  const limits: [field: string, type: string, unit?: string][] = [
    ["ogr_szerokosc", "width", "m"],
    ["ogr_nosnosc", "weight"],
    ["ogr_nacisk", "axle_load"],
    ["ogr_skrajnia_pionowa", "height"],
    ["ogr_skrajnia_pozioma", "width"],
  ];
  return limits.flatMap(([field, type, unit]) => {
    const value = decimal(getXmlChildText(it, field));
    if (value === undefined || value === 0) return [];
    return [{ type, value, ...(unit ? { unit } : {}) }];
  });
}

/** Where the affected carriageway leads, as a section names it: "w. Mszana - w. Świerklany, kier. Gliwice". */
const towards = (section: string | undefined) =>
  /(?:^|[\s,])kier(?:unek|\.)\s*(.+)$/iu.exec(section ?? "")?.[1]?.trim() || undefined;

/**
 * A record's own id, which GDDKiA gives none: its road, kilometre and position,
 * the section, which names the carriageway, and the instant it began. Each is
 * set when the obstruction is entered. What is revised while it stands (the
 * type, the flags, the end, the text) is left out, so that a revision keeps the
 * id, while works now and a closure of the same spot next month are two.
 */
const localIdOf = (it: XmlObject): string => {
  const fields = ["nr_drogi", "km", "geo_lat", "geo_long", "nazwa_odcinka", "data_powstania"];
  const basis = fields.map((field) => getXmlChildText(it, field)?.trim() ?? null);
  return sha256Hex(jcs(basis)).slice(0, 16);
};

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
  let unknownTypes = 0;
  // One row for each id. Of two that cannot be told apart, the one that closes the
  // road, whichever the list has first.
  const rows = new Map<string, { it: XmlObject; lat: number; lng: number }>();
  for (const it of getXmlChildren(root, "utr")) {
    const rawLat = getXmlChildText(it, "geo_lat")?.trim();
    const rawLng = getXmlChildText(it, "geo_long")?.trim();
    // Its id is made of its place as well, so one without says not which it is.
    if (!rawLat || !rawLng) {
      skipEvent(src.id, "no_geometry");
      continue;
    }
    const lat = Number(rawLat);
    const lng = Number(rawLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      skipEvent(src.id, "malformed");
      continue;
    }

    const localId = localIdOf(it);
    const before = rows.get(localId)?.it;
    // The same row twice is one.
    if (before !== undefined && jcs(before) !== jcs(it)) countSkipped(src.id, "malformed");
    if (before === undefined || (closes(it) && !closes(before)))
      rows.set(localId, { it, lat, lng });
  }

  for (const [localId, { it, lat, lng }] of rows) {
    const typ = getXmlChildText(it, "typ");
    if (typ?.trim() && !TYPES.has(typ.trim())) unknownTypes++;
    const road = getXmlChildText(it, "nr_drogi");
    const section = getXmlChildText(it, "nazwa_odcinka");
    const text = getXmlChildText(it, "objazd");
    const bridge = bool(getXmlChildText(it, "awaria_mostu"));
    const closed = closes(it);
    const { type, category, isPlanned } = typeOf({ typ, closed, bridge });
    const classification = gddkiaClassification(typ, bridge);
    const restrictions = restrictionsOf(it);
    const speedLimit = decimal(getXmlChildText(it, "ogr_predkosc"));
    const direction = getXmlChildText(it, "kierunek") || towards(section);

    const startKm = decimal(getXmlChildText(it, "km"));
    const lengthKm = decimal(getXmlChildText(it, "dl"));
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
      ...(closed ? { roadState: "closed" as const } : {}),
      ...(speedLimit ? { speedLimitKph: speedLimit } : {}),
      ...(restrictions.length > 0 ? { restrictions } : {}),
      direction,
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

  recordSkipped(src.id, "unknown_value", unknownTypes);

  return out;
}
