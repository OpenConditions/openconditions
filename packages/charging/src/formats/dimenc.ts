import {
  countSkipped,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  readList,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import { colocateSites } from "../colocate.js";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { lookup, siteId } from "../records.js";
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
    // ArcGIS reports an error with status 200, as an object without features.
    return readList(body, "the DIMENC register", "features").flatMap((feature) => {
      if (isRecord(feature) && isRecord(feature["properties"])) return [feature];
      malformed();
      return [];
    });
  });
}

/** `NC-98800-2022-5-S-PC1`: the station's id, then the number of the charge point. */
const POINT_ID = /^(.+-S)-PC\d+$/;

/** Three phases of 63 A at 400 V, the most a Type 2 plug gives in AC. */
const TYPE_2_AC_MAX_KW = 43.7;

/**
 * The declared power is the charge point's. A domestic socket carries a
 * fraction of it at most, even where the form names no other plug. A Type 2
 * plug cannot have a power above its limit: at least one of the 44 kW declared
 * is that of a post with two 22 kW plugs.
 */
function connectorsOf(point: Raw, unread: () => void): ConnectorInput[] {
  const maxPowerKw = parsePowerKw(point["PUISSANCE_MAX_kW"]);
  const plugs = listOf(point["PRISE_CONNECTEUR"]).flatMap((name) => {
    const plug = lookup(PLUGS, name, unread);
    return plug === undefined ? [] : [plug];
  });
  return (plugs.length === 0 ? [{ id: "1", standard: "UNKNOWN" }] : plugs).map((plug) =>
    maxPowerKw === undefined ||
    plug.standard === "DOMESTIC_E" ||
    (plug.standard === "IEC_62196_T2" && maxPowerKw > TYPE_2_AC_MAX_KW)
      ? plug
      : { ...plug, maxPowerKw },
  );
}

/** A station's id without its postal code, which the register corrects: `2025-46-S`. */
const declarationOf = (stationId: string) => stationId.replace(/^NC-\d{5}-/, "");

/**
 * Gives a station without charge points those declared under its year and
 * number with another postal code, where one station and one set match.
 */
function rejoin(points: Map<string, Map<string, Raw>>, stationIds: ReadonlySet<string>): void {
  const byDeclaration = (ids: readonly string[]) => {
    const groups = new Map<string, string[]>();
    for (const id of ids) {
      const key = declarationOf(id);
      groups.set(key, [...(groups.get(key) ?? []), id]);
    }
    return groups;
  };
  const strays = byDeclaration([...points.keys()].filter((id) => !stationIds.has(id)));
  const lacking = byDeclaration([...stationIds].filter((id) => !points.has(id)));
  for (const [declaration, [stationId, ...others]] of lacking) {
    const [stray, ...more] = strays.get(declaration) ?? [];
    const held = stray === undefined ? undefined : points.get(stray);
    if (stationId === undefined || stray === undefined || held === undefined) continue;
    if (others.length > 0 || more.length > 0) continue;
    points.set(stationId, held);
    points.delete(stray);
  }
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
 * charge points, whose ids start with their station's, save for a postal code
 * corrected on the station alone. A station whose charge points the table
 * lacks keeps the number it declares; a charge point of no station is
 * malformed. An operator may declare a station before it opens and
 * the register names no closure, so the lifecycle is unknown. The declared
 * prices are left unread: they are undated, and some are only intended. So is
 * the free or paid box, which some of those prices contradict.
 */
export function parseDimenc(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const malformed = () => recordSkipped(feed.id, "malformed");
  // A point belongs to a station, which is listed by itself.
  const part = () => countSkipped(feed.id, "malformed");
  const unread = () => recordSkipped(feed.id, "unknown_value");
  const stations = rowsOf(payloads["main"], malformed);
  const table = rowsOf(payloads["points"], part);

  const points = new Map<string, Map<string, Raw>>();
  for (const { properties } of table) {
    const point = properties as Raw;
    const key = text(point["ID_PC"]);
    const stationId = key?.match(POINT_ID)?.[1];
    const held = stationId === undefined ? undefined : (points.get(stationId) ?? new Map());
    if (key === undefined || stationId === undefined || held?.has(key) !== false) {
      part();
      continue;
    }
    points.set(stationId, held.set(key, point));
  }

  const stationIds = stations.flatMap((s) => text((s["properties"] as Raw)["ID_STATION"]) ?? []);
  rejoin(points, new Set(stationIds));
  // An empty table, or ids of another form: published, it would take every site's plugs away.
  if (stationIds.length > 0 && !stationIds.some((id) => points.has(id))) {
    throw new Error("no charge point of a station in the register");
  }

  const seen = new Set<string>();
  for (const feature of stations) {
    const row = feature["properties"] as Raw;
    const stationId = text(row["ID_STATION"]);
    if (stationId === undefined || seen.has(stationId)) {
      recordUnread(
        feed.id,
        "malformed",
        stationId === undefined ? undefined : siteId(feed, stationId),
      );
      continue;
    }
    seen.add(stationId);
    const declared = points.get(stationId) ?? new Map<string, Raw>();
    points.delete(stationId);
    const geometry = isRecord(feature["geometry"]) ? feature["geometry"] : {};
    const [lon, lat] = Array.isArray(geometry["coordinates"]) ? geometry["coordinates"] : [];
    const at = placeFromText(lat, lon);
    if (at === undefined) {
      recordUnread(feed.id, unplacedReason(lat, lon), siteId(feed, stationId));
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
