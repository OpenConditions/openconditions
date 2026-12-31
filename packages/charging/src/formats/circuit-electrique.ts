import {
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
} from "@openconditions/ingest-framework/importer";
import type { OcpiTariff } from "@openconditions/ocpi";
import { colocateSites } from "../colocate.js";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { compareIds, lookup } from "../records.js";
import { type EvseInput, evseKey, parsePowerKw, siteDraft } from "../site.js";
import { tariffDraft } from "../tariff.js";
import { type DelimitedRow, readDelimited } from "./delimited.js";
import { placeFromText, type Raw, text, unplacedReason } from "./raw.js";

const POINT = "Nom de la borne de recharge";
const SITE = "Nom du parc";
const STREET = "Rue";
const CITY = "Ville";
const PROVINCE = "Province";
const POSTAL_CODE = "Code Postal";
const LEVEL = "Niveau de recharge";
const LATITUDE = "Latitude";
const LONGITUDE = "Longitude";
const PRICE = "Coût";
const PRICING = "Mode de tarification";
const PLACE = "Type d’emplacement";
const POWER = "Puissance (kW)";

const COLUMNS = [
  POINT,
  SITE,
  STREET,
  CITY,
  PROVINCE,
  POSTAL_CODE,
  LEVEL,
  LATITUDE,
  LONGITUDE,
  PRICE,
  PRICING,
  PLACE,
  POWER,
] as const;

const OPERATOR = { name: "Circuit électrique", website: "https://www.lecircuitelectrique.com/" };
/** Where the operator explains its prices, taxes included. */
const PRICES_URL = "https://www.lecircuitelectrique.com/tarifs";

/** The operator's glossary: level 2 delivers AC, a BRCC (fast charger) DC. */
const CURRENTS: Readonly<Record<string, "ac" | "dc">> = { "Niveau 2": "ac", BRCC: "dc" };

/**
 * What a price is for. A tiered one is a starting price: the file gives
 * neither its unit (13.8 per hour, 0.38 per kWh) nor the tier it applies to,
 * so it stays a text.
 */
const PRICINGS: Readonly<Record<string, "TIME" | "FLAT" | "text">> = {
  "par heure": "TIME",
  "par session": "FLAT",
  "par palier (à partir de)": "text",
};

/** `sur rue` is a kerbside space; `stationnement` may be a lot or a garage. */
const PLACES: Readonly<Record<string, "on_street" | null>> = {
  "sur rue": "on_street",
  stationnement: null,
};

/** `8200, Boulevard de Rome`: the house number before the street, but not `12e avenue`. */
const HOUSE_NUMBER = /^(\d+(?:-\d+)?[a-df-z]?)(?:,\s*|\s+)(\S.*)$/i;

function streetOf(value: string | undefined): { street?: string; houseNumber?: string } {
  const m = value?.match(HOUSE_NUMBER);
  if (m?.[1] !== undefined && m[2] !== undefined) return { houseNumber: m[1], street: m[2] };
  return value === undefined ? {} : { street: value };
}

/** Whether a body is the list: its first line names every column. */
function isList(body: Buffer): boolean {
  const end = body.indexOf("\n");
  const line = body.toString("utf8", 0, end < 0 ? body.length : end);
  const header = line.split(",").map((name) => name.replace(/["\uFEFF]/g, "").trim());
  return COLUMNS.every((column) => header.includes(column));
}

interface Point {
  key: string;
  at: [number, number];
  row: DelimitedRow;
}

/** The price a row states: a tariff, or a tiered starting price; undefined for none it can use. */
function priceOf(
  row: DelimitedRow,
  unread: () => void,
): { tariff: OcpiTariff } | { tier: number } | undefined {
  const written = text(row[PRICE]);
  const pricing = text(row[PRICING]);
  if (written === undefined || pricing === undefined) return undefined;
  const type = lookup(PRICINGS, pricing, unread);
  if (type === undefined) return undefined;
  const price = /^\d+(?:\.\d+)?$/.test(written) ? Number(written) : Number.NaN;
  if (!Number.isFinite(price)) {
    unread();
    return undefined;
  }
  if (type === "text") return { tier: price };
  return {
    tariff: {
      id: `${type}:${price}`,
      currency: "CAD",
      tax_included: "YES",
      tariff_alt_url: PRICES_URL,
      elements: [{ price_components: [{ type, price, step_size: 1 }] }],
    },
  };
}

/** The starting prices of a site's fast chargers, in the list's words. */
function tierText(prices: ReadonlySet<number>): string | undefined {
  if (prices.size === 0) return undefined;
  const amounts = [...prices].sort((a, b) => a - b);
  const written = amounts.map((price) => `${price.toFixed(2).replace(".", ",")} $`);
  return `Recharge rapide, par palier (à partir de) : ${written.join(" ; ")}`;
}

/**
 * A charge point of a merged site keeps the name of its own list entry as its
 * directions: one car park's levels (`Stationnement P3`, `P4`) are entries of
 * their own. Elsewhere it would only repeat the site's name.
 */
function withoutRepeatedNames(out: ParseOutput): ParseOutput {
  for (const site of out.features) {
    const name = JSON.stringify(site["name"]);
    for (const { details } of (site["components"] ?? []) as { details: Raw }[]) {
      if (JSON.stringify(details["directions"]) === name) delete details["directions"];
    }
  }
  return out;
}

/** The value every point states alike; undefined when one leaves it out or states another. */
function shared<T>(values: readonly (T | undefined)[]): T | undefined {
  return values.every((v) => v === values[0]) ? values[0] : undefined;
}

/**
 * The station list of Circuit électrique, Hydro-Québec's network: one row per
 * charge point, with its number, place, level, power and price. It has no
 * site id, so the charge points of one site name and postal code are one
 * site, and the network's sites within 15 m of each other are then one; a
 * site takes its position and address from the lowest numbered charge point,
 * whatever the order of the rows. The list names no plug and no live status.
 * A body that is not the list fails the parse. A row without a number or a
 * site name, or listed again at its site, is malformed.
 */
export function parseCircuitElectrique(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const unread = () => recordSkipped(feed.id, "unknown_value");
  const sites = new Map<string, Map<string, Point>>();
  for (const body of payloads["main"] ?? []) {
    // An error page read as an empty list would withdraw every site.
    if (!isList(body)) throw new Error("not the station list of Circuit électrique");
    readDelimited(body, { delimiter: ",", columns: COLUMNS }, (row) => {
      const key = text(row[POINT]);
      const name = text(row[SITE]);
      const area = text(row[POSTAL_CODE])?.replace(/\s+/g, "").toUpperCase() ?? text(row[CITY]);
      if (key === undefined || name === undefined || area === undefined) {
        recordSkipped(feed.id, "malformed");
        return;
      }
      const at = placeFromText(row[LATITUDE], row[LONGITUDE]);
      if (at === undefined) {
        recordSkipped(feed.id, unplacedReason(row[LATITUDE], row[LONGITUDE]));
        return;
      }
      const stationId = `${name}, ${area}`;
      const points = sites.get(stationId) ?? new Map<string, Point>();
      sites.set(stationId, points);
      if (points.has(evseKey(key))) recordSkipped(feed.id, "malformed");
      else points.set(evseKey(key), { key, at, row });
    });
  }
  for (const [stationId, held] of sites) {
    const points = [...held.values()].sort((a, b) => compareIds(a.key, b.key));
    const [lead] = points;
    if (lead === undefined) continue;
    const name = text(lead.row[SITE]);
    const tariffs = new Map<string, OcpiTariff>();
    const tiers = new Set<number>();
    const evses = points.map(({ key, at, row }): EvseInput => {
      const price = priceOf(row, unread);
      const current = lookup(CURRENTS, text(row[LEVEL]), unread);
      const maxPowerKw = parsePowerKw(row[POWER]);
      if (price !== undefined && "tier" in price) tiers.add(price.tier);
      const tariff = price !== undefined && "tariff" in price ? price.tariff : undefined;
      if (tariff !== undefined) tariffs.set(tariff.id, tariff);
      const moved = at[0] !== lead.at[0] || at[1] !== lead.at[1];
      return {
        key,
        uid: key,
        physicalReference: key,
        ...(moved ? { position: at } : {}),
        ...(name === undefined ? {} : { directions: [{ lang: "fr", text: name }] }),
        connectors: [
          {
            id: "1",
            standard: "UNKNOWN",
            ...(current === undefined ? {} : { current }),
            ...(maxPowerKw === undefined ? {} : { maxPowerKw }),
            ...(tariff === undefined ? {} : { tariffIds: [tariff.id] }),
          },
        ],
      };
    });
    const { row } = lead;
    const parkingType = shared(points.map((p) => lookup(PLACES, text(p.row[PLACE]), unread)));
    out.features.push(
      siteDraft(
        feed,
        {
          stationId,
          point: lead.at,
          lang: "fr",
          name,
          operator: OPERATOR,
          address: {
            ...streetOf(text(row[STREET])),
            postalCode: text(row[POSTAL_CODE]),
            city: text(row[CITY]),
            region: text(row[PROVINCE]),
          },
          ...(parkingType === undefined ? {} : { parkingType }),
          tariffText: tierText(tiers),
          evses,
        },
        ctx.fetchedAt,
      ),
    );
    for (const tariff of tariffs.values()) {
      const offer = tariffDraft(feed, stationId, tariff, {
        fetchedAt: ctx.fetchedAt,
        point: lead.at,
      });
      if (offer !== undefined) out.offers.push(offer);
    }
  }
  return withoutRepeatedNames(colocateSites(out));
}
