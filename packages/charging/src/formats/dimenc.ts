import {
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
} from "@openconditions/ingest-framework";
import { colocateSites } from "../colocate.js";
import type { ChargingCatalogFeed } from "../feed-schema.js";
import { lookup } from "../records.js";
import { type ConnectorInput, type EvseInput, evseKey, parsePowerKw, siteDraft } from "../site.js";
import { isRecord, placeFromText, positiveInteger, type Raw, text, unplacedReason } from "./raw.js";

/** The plugs of the declaration form; `Autre` is a plug it does not name. */
const PLUGS: Readonly<Record<string, ConnectorInput>> = {
  E: { id: "E", standard: "DOMESTIC_E", format: "socket", current: "ac" },
  T2: { id: "T2", standard: "IEC_62196_T2", current: "ac" },
  Combo2: { id: "Combo2", standard: "IEC_62196_T2_COMBO", format: "cable", current: "dc" },
  CHAdeMO: { id: "CHAdeMO", standard: "CHADEMO", format: "cable", current: "dc" },
  Autre: { id: "Autre", standard: "UNKNOWN" },
};

const listOf = (value: unknown): string[] =>
  (text(value) ?? "").split(",").flatMap((item) => text(item) ?? []);

/** The rows of a layer's or a table's GeoJSON answer, whose table rows have no geometry. */
function rowsOf(bodies: readonly Buffer[] | undefined, malformed: () => void): Raw[] {
  return (bodies ?? []).flatMap((body) => {
    const doc = JSON.parse(body.toString("utf8")) as unknown;
    // ArcGIS reports an error with status 200: read as empty, it would withdraw every site.
    if (!isRecord(doc) || !Array.isArray(doc["features"])) {
      throw new Error("not a feature collection of the DIMENC register");
    }
    return doc["features"].flatMap((feature: unknown) => {
      if (isRecord(feature) && isRecord(feature["properties"])) return [feature];
      malformed();
      return [];
    });
  });
}

/** `NC-98800-2022-5-S-PC1`: the station's id, then the number of the charge point. */
const POINT_ID = /^(.+-S)-PC\d+$/;

/**
 * The declared power is the charge point's. A domestic socket carries a
 * fraction of it at most, even where the form names no other plug.
 */
function connectorsOf(point: Raw, unread: () => void): ConnectorInput[] {
  const maxPowerKw = parsePowerKw(point["PUISSANCE_MAX_kW"]);
  const plugs = listOf(point["PRISE_CONNECTEUR"]).flatMap((name) => {
    const plug = lookup(PLUGS, name, unread);
    return plug === undefined ? [] : [plug];
  });
  return (plugs.length === 0 ? [{ id: "1", standard: "UNKNOWN" }] : plugs).map((plug) =>
    maxPowerKw === undefined || plug.standard === "DOMESTIC_E" ? plug : { ...plug, maxPowerKw },
  );
}

/**
 * When a charge point is open, in the declaration's words; `true` for every
 * hour of every day. `24/24` alone leaves the days open, and a remark
 * (`Selon accessibilité du parking`) limits what the boxes say.
 */
function hoursOf(point: Raw): string | true | undefined {
  const remark = text(point["INFO_OUVERTURE"]);
  if (remark !== undefined) return remark;
  const range = text(point["AMPLITUDE_OUVERTURE"]);
  if (range === "24/24,7/7jours") return true;
  return range === "horaires" ? undefined : range;
}

function openingOf(points: readonly Raw[]) {
  const hours = points.map(hoursOf);
  if (hours.length > 0 && hours.every((h) => h === true)) return { twentyFourSeven: true };
  // Remarks that differ between charge points say nothing of the site as a whole.
  const [first] = hours;
  return typeof first === "string" && hours.every((h) => h === first)
    ? { openingHoursText: first }
    : {};
}

/**
 * New Caledonia's register of charging points open to the public, which their
 * operators declare to the DIMENC: a layer of stations, and a table of the
 * charge points, whose ids start with their station's. A station whose charge
 * points the table lacks keeps the number it declares; a charge point of no
 * station is malformed. An operator may declare a station before it opens and
 * the register names no closure, so the lifecycle is unknown. The declared
 * prices are left unread: they are undated, and some are only intended.
 */
export function parseDimenc(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const malformed = () => recordSkipped(feed.id, "malformed");
  const unread = () => recordSkipped(feed.id, "unknown_value");
  const stations = rowsOf(payloads["main"], malformed);
  const table = rowsOf(payloads["points"], malformed);
  if (stations.length > 0 && table.length === 0) throw new Error("no charge point in the register");

  const points = new Map<string, Map<string, Raw>>();
  for (const { properties } of table) {
    const point = properties as Raw;
    const key = text(point["ID_PC"]);
    const stationId = key?.match(POINT_ID)?.[1];
    const held = stationId === undefined ? undefined : (points.get(stationId) ?? new Map());
    if (key === undefined || stationId === undefined || held?.has(key) !== false) {
      malformed();
      continue;
    }
    points.set(stationId, held.set(key, point));
  }

  const seen = new Set<string>();
  for (const feature of stations) {
    const row = feature["properties"] as Raw;
    const stationId = text(row["ID_STATION"]);
    if (stationId === undefined || seen.has(stationId)) {
      malformed();
      continue;
    }
    seen.add(stationId);
    const declared = points.get(stationId) ?? new Map<string, Raw>();
    points.delete(stationId);
    const geometry = isRecord(feature["geometry"]) ? feature["geometry"] : {};
    const [lon, lat] = Array.isArray(geometry["coordinates"]) ? geometry["coordinates"] : [];
    const at = placeFromText(lat, lon);
    if (at === undefined) {
      recordSkipped(feed.id, unplacedReason(lat, lon));
      continue;
    }
    const evses = [...declared].map(
      ([key, point]): EvseInput => ({
        key: evseKey(key),
        uid: key,
        connectors: connectorsOf(point, unread),
      }),
    );
    const quantity = positiveInteger(row["NB_POINTS_CHARGE"]);
    if (evses.length === 0 && quantity !== undefined) {
      evses.push({ key: "1", quantity, connectors: [{ id: "1", standard: "UNKNOWN" }] });
    }
    const operator = text(row["NOM_OPERATEUR"]);
    const owner = text(row["NOM_AMENAGEUR"]);
    const commune = text(row["CODE_COMMUNE"]);
    out.features.push(
      siteDraft(
        feed,
        {
          stationId,
          point: at,
          lang: "fr",
          name: text(row["NOM_STATION"]) ?? text(row["NOM_COMMERCIAL"]),
          ...(operator === undefined ? {} : { operator: { name: operator } }),
          ...(owner === undefined ? {} : { owner: { name: owner } }),
          address: {
            street: text(row["ADRESSE_STATION"]),
            postalCode: text(row["CODE_POSTAL"]),
            city: text(row["COMMUNE"]),
          },
          ...(commune === undefined ? {} : { geocodes: [{ scheme: "insee", code: commune }] }),
          ...openingOf([...declared.values()]),
          timeZone: "Pacific/Noumea",
          audience: "public",
          lifecycle: "unknown",
          evses,
        },
        ctx.fetchedAt,
      ),
    );
  }
  for (const orphans of points.values()) for (const _ of orphans) malformed();
  return colocateSites(out);
}
