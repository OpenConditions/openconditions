import {
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
} from "@openconditions/ingest-framework";
import type { OcpiTariff } from "@openconditions/ocpi";
import type { ChargingCatalogFeed } from "../feed-schema.js";
import {
  type ConnectorInput,
  type EvseInput,
  type EvseStatus,
  evseKey,
  evseStatusDraft,
  instantIn,
  parsePowerKw,
  siteDraft,
  statusIsLive,
} from "../site.js";
import { tariffDraft } from "../tariff.js";
import { isRecord, placeFromText, type Raw, text, unplacedReason } from "./raw.js";

const ZONE = "Asia/Singapore";

/** A plug type as DataMall names it. */
function standardOf(name: string | undefined): string {
  const n = (name ?? "").toLowerCase().replace(/[\s_-]+/g, "");
  if (/ccs1|combo1|type1combo/.test(n)) return "IEC_62196_T1_COMBO";
  if (/ccs|combo/.test(n)) return "IEC_62196_T2_COMBO";
  if (/chademo/.test(n)) return "CHADEMO";
  if (/gb\/?t/.test(n)) return /dc/.test(n) ? "GBT_DC" : "GBT_AC";
  if (/type1|j1772/.test(n)) return "IEC_62196_T1";
  if (/type2/.test(n)) return "IEC_62196_T2";
  return "UNKNOWN";
}

/**
 * An evId's status: 0 is occupied, which DataMall's guide says covers a
 * charging, reserved or blocked point, so it says no more than in use; 1
 * available; "" not available, which covers a point out of order,
 * inoperative, of unknown state, planned or removed, so it says no more than
 * unknown. A charger's 100, every one of its points not available, is the
 * same. A missing status says nothing.
 */
const STATES: Readonly<Record<string, EvseStatus>> = {
  "0": "occupied",
  "1": "available",
  "": "unknown",
  "100": "unknown",
};

const trimmed = (n: number) => String(Math.round(n * 1e6) / 1e6);

/**
 * A plug type's price as a tariff: per kWh an energy price, per hour a time
 * price, in Singapore dollars including GST as the guide states. Undefined
 * for a price or unit it cannot read.
 */
function tariffOf(plug: Raw): OcpiTariff | undefined {
  const price = Number(text(plug["price"]));
  const unit = text(plug["priceType"])
    ?.replace(/^\$\s*\/\s*/, "")
    .toLowerCase();
  if (!Number.isFinite(price) || price < 0) return undefined;
  const type = unit === "kwh" ? "ENERGY" : unit === "h" ? "TIME" : undefined;
  if (type === undefined) return undefined;
  return {
    id: `${unit === "kwh" ? "kWh" : "h"}-${trimmed(price)}`,
    currency: "SGD",
    tax_included: "YES",
    elements: [{ price_components: [{ type, price }] }],
  };
}

const listOf = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** A batch file's stations, and when it was written where it says so. */
interface Batch {
  stations: unknown[];
  updatedAt?: string;
}

/**
 * The stations of a batch file: under `evLocationsData`, as the live file
 * writes them beside its `LastUpdatedTime` (Singapore wall-clock time), under
 * DataMall's usual `value` (the list, or an object holding `evLocationsData`),
 * or the list itself.
 */
function batchOf(body: Buffer): Batch {
  const doc = JSON.parse(body.toString("utf8")) as unknown;
  if (Array.isArray(doc)) return { stations: doc };
  if (!isRecord(doc)) return { stations: [] };
  const inner = isRecord(doc["value"]) ? doc["value"] : doc;
  const list = inner["evLocationsData"] ?? inner["value"];
  const updatedAt = instantIn(ZONE, inner["LastUpdatedTime"] ?? doc["LastUpdatedTime"]);
  return {
    stations: Array.isArray(list) ? list : [],
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

/** The station's six-digit postal code: its own field, else the end of its address. */
function postalCodeOf(station: Raw): string | undefined {
  // A code written as a number has lost its leading zero.
  const code = text(station["postalCode"])?.padStart(6, "0");
  if (code !== undefined && /^\d{6}$/.test(code)) return code;
  return text(station["address"])?.match(/\b(\d{6})$/)?.[1];
}

/**
 * The guide's `locationId`, made as the guide says it is: the longitude's six
 * decimals, then the postal code. The live batch file leaves the id out.
 */
function derivedId(lon: number, postalCode: string | undefined): string | undefined {
  return postalCode === undefined ? undefined : `${lon.toFixed(6).split(".")[1]}${postalCode}`;
}

/** One station's record, with the chargers of every record of the same derived id. */
interface Station {
  id: string;
  point: [number, number];
  postalCode?: string;
  record: Raw;
  chargers: Raw[];
  updatedAt?: string;
}

/** The placed stations of the batch files, by id; what cannot be kept is counted. */
function stationsOf(feed: ChargingCatalogFeed, bodies: readonly Buffer[]): Station[] {
  const byId = new Map<string, Station>();
  for (const { stations, updatedAt } of bodies.map(batchOf)) {
    for (const record of stations) {
      if (!isRecord(record)) {
        recordSkipped(feed.id, "malformed");
        continue;
      }
      // `longtitude` is the guide's own spelling.
      const [lat, lon] = [record["latitude"], record["longtitude"] ?? record["longitude"]];
      const point = placeFromText(lat, lon);
      if (point === undefined) {
        recordSkipped(feed.id, unplacedReason(lat, lon));
        continue;
      }
      const stated = text(record["locationId"]);
      // The location id ends in the six-digit postal code.
      const postalCode = postalCodeOf(record) ?? stated?.match(/(\d{6})$/)?.[1];
      const id = stated ?? derivedId(point[0], postalCode);
      const known = id === undefined ? undefined : byId.get(id);
      if (id === undefined || (known !== undefined && stated !== undefined)) {
        recordSkipped(feed.id, "malformed");
        continue;
      }
      const chargers = listOf(record["chargingPoints"]);
      if (known !== undefined) {
        // Two records that share a derived id stand at one longitude and
        // postal code: one location, listed in parts.
        known.chargers.push(...chargers);
        continue;
      }
      byId.set(id, {
        id,
        point,
        ...(postalCode === undefined ? {} : { postalCode }),
        record,
        chargers,
        ...(updatedAt === undefined ? {} : { updatedAt }),
      });
    }
  }
  return [...byId.values()];
}

/** A charge point as its evId row names it, with the plugs it has. */
interface Point {
  key: string;
  row: Raw;
  plugs: Raw[];
}

/**
 * A charger's charge points, one per evId. The live file lists the evIds
 * under each plug type, so a point has the plugs that name it; the guide
 * lists them beside the plug types, so each point has them all. A charger
 * without evIds is the charge point itself.
 */
function pointsOf(charger: Raw, fallbackKey: string): Point[] {
  const plugs = listOf(charger["plugTypes"]);
  const points = new Map<string, Point>();
  const add = (evIds: unknown, own: readonly Raw[]) => {
    for (const row of listOf(evIds)) {
      const key = text(row["evCpId"]) ?? text(row["id"]);
      if (key === undefined) continue;
      const known = points.get(key);
      if (known === undefined) points.set(key, { key, row, plugs: [...own] });
      else known.plugs.push(...own.filter((plug) => !known.plugs.includes(plug)));
    }
  };
  add(charger["evIds"], plugs);
  for (const plug of plugs) add(plug["evIds"], [plug]);
  if (points.size > 0) return [...points.values()];
  return [{ key: text(charger["id"]) ?? fallbackKey, row: charger, plugs }];
}

/** `AC` or `DC`: a plug's `current` in the live file, its `powerRating` in the guide. */
function currentOf(plug: Raw): "ac" | "dc" | undefined {
  const rating = (text(plug["current"]) ?? text(plug["powerRating"]))?.toLowerCase();
  return rating === "ac" || rating === "dc" ? rating : undefined;
}

/**
 * LTA DataMall's EV charging points batch, the file its `EVCBatch` link
 * names: a location per site (`locationId`, the longitude's decimals and the
 * postal code, made from the two where the file leaves it out), each evId of
 * its chargers (the guide's "individual charging points") one charge point
 * with its plug types as connectors and the charger's position as its
 * reference, read by its own status; a charger without evIds is one charge
 * point read by the charger's status. "24 hours" is round the clock. Statuses
 * are read as of the file's `LastUpdatedTime`, or of the fetch without one.
 * Prices include GST. The live file departs from the guide's record in its
 * names, and both are read. A location that has no id and no postal code to
 * make one from, or is listed again under its stated id, is malformed; one
 * without a position, or with one that places nothing, is counted as such. A
 * plug type or a status the guide does not list is left unread and counted.
 */
export function parseLta(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  for (const station of stationsOf(feed, payloads["main"] ?? [])) {
    const { id: stationId, point, postalCode, record, chargers, updatedAt } = station;
    const live = statusIsLive(updatedAt, ctx.fetchedAt);
    const tariffs = new Map<string, OcpiTariff>();
    const evses: EvseInput[] = [];
    const states: { key: string; status: EvseStatus }[] = [];
    const seen = new Set<string>();
    const connectorOf = (plug: Raw): Omit<ConnectorInput, "id"> => {
      const tariff = tariffOf(plug);
      if (tariff !== undefined) tariffs.set(tariff.id, tariff);
      const current = currentOf(plug);
      // The live file writes the kW as `powerRating`, the guide as `chargingSpeed`.
      const kw = parsePowerKw(plug["chargingSpeed"]) ?? parsePowerKw(plug["powerRating"]);
      const name = text(plug["plugType"]);
      const standard = standardOf(name);
      if (name !== undefined && standard === "UNKNOWN") recordSkipped(feed.id, "unknown_value");
      return {
        standard,
        ...(current === undefined ? {} : { current }),
        ...(kw === undefined ? {} : { maxPowerKw: kw }),
        ...(tariff === undefined ? {} : { tariffIds: [tariff.id] }),
      };
    };
    for (const [c, charger] of chargers.entries()) {
      const connectors = new Map(
        listOf(charger["plugTypes"]).map((plug) => [plug, connectorOf(plug)] as const),
      );
      const position = text(charger["position"]);
      for (const { key, row, plugs } of pointsOf(charger, `${stationId}-${c + 1}`)) {
        // A point listed again, under another charger or in another part of
        // the location, is the first one: its site and its status say one thing.
        if (seen.has(evseKey(key))) continue;
        seen.add(evseKey(key));
        evses.push({
          key,
          ...(position === undefined ? {} : { physicalReference: position }),
          connectors: plugs.flatMap((plug, i) => {
            const connector = connectors.get(plug);
            return connector === undefined ? [] : [{ id: String(i + 1), ...connector }];
          }),
        });
        const state =
          typeof row["status"] === "string" ? row["status"].trim() : text(row["status"]);
        if (state === undefined) continue;
        const status = Object.hasOwn(STATES, state) ? STATES[state] : undefined;
        if (status === undefined) recordSkipped(feed.id, "unknown_value");
        else if (live) states.push({ key, status });
      }
    }

    const address = text(record["address"]);
    const operator = chargers.map((c) => text(c["operator"])).find((o) => o !== undefined);
    const hours = chargers
      .map((c) => text(c["operatingHours"]) ?? text(c["operationHours"]))
      .find((h) => h !== undefined);
    const allDay = hours !== undefined && /^24\s*hours?$/i.test(hours);
    out.features.push(
      siteDraft(
        feed,
        {
          stationId,
          point,
          name: text(record["name"]),
          lang: "en",
          ...(operator === undefined ? {} : { operator: { name: operator } }),
          address: { text: address, postalCode },
          ...(allDay
            ? { twentyFourSeven: true }
            : hours === undefined
              ? {}
              : { openingHoursText: hours }),
          evses,
        },
        ctx.fetchedAt,
      ),
    );
    for (const tariff of tariffs.values()) {
      const offer = tariffDraft(feed, stationId, tariff, { fetchedAt: ctx.fetchedAt, point });
      if (offer !== undefined) out.offers.push(offer);
    }
    for (const { key, status } of states) {
      out.observations.push(
        evseStatusDraft(
          feed,
          {
            stationId,
            evseKey: key,
            status,
            point,
            ...(updatedAt === undefined ? {} : { at: updatedAt }),
          },
          ctx,
        ),
      );
    }
  }
  return out;
}
