import { createHash } from "node:crypto";
import {
  countSkipped,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  readAnswer,
  recordSkipped,
  recordUnread,
  type StatusIndex,
  type StatusOutput,
} from "@openconditions/ingest-framework/importer";
import type { AUTHENTICATION_METHODS, PAYMENT_METHODS } from "@openconditions/model";
import { CONNECTOR_STANDARDS } from "@openconditions/model-charging";
import type { OcpiTariff } from "@openconditions/ocpi";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { osmOpeningHours, type WeeklyPeriod } from "../hours.js";
import { own, siteId } from "../records.js";
import {
  type ChargingMode,
  type ConnectorInput,
  type EvseInput,
  type EvseStatus,
  emi3Of,
  type ImageCategory,
  type ImageInput,
  instantIn,
  type PowerType,
  parsePowerKw,
  type SiteInput,
  siteDraft,
  statusIsLive,
} from "../site.js";
import { indexStatus, type StatusIndexDraft, statusReader, subjectsOf } from "../status.js";
import { tariffDraft } from "../tariff.js";
import { isRecord, placeFromText, type Raw, rowsOf, text, unplacedReason } from "./raw.js";

const ZONE = "Europe/Warsaw";

const STANDARDS: ReadonlySet<string> = new Set(CONNECTOR_STANDARDS);

/** One of the dictionary's tables (`connector_interface`, `charging_mode`): names by id. */
function dictionaryTable(dictionary: Raw[], table: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const tables of dictionary) {
    const list = tables[table];
    if (!Array.isArray(list)) continue;
    for (const entry of list.filter(isRecord)) {
      const id = text(entry["id"]);
      const name = text(entry["name"]);
      if (id !== undefined && name !== undefined) names.set(id, name);
    }
  }
  return names;
}

const CABLE_SUFFIX = /^(.*?)(?:_[FM])?_(NO)?CABLE$/;

/**
 * The interfaces whose names are no OCPI standard's: the Type 3A socket
 * (`IEC-62196-T3A-F`), China's GB/T parts 2 (AC) and 3 (DC) and the Megawatt
 * Charging System by its IEC number.
 */
const RENAMED: Readonly<Record<string, string>> = {
  IEC_62196_T3A_F: "IEC_62196_T3A",
  CHINA_PART2: "GBT_AC",
  CHINA_PART3: "GBT_DC",
  IEC_TS_63379: "MCS",
};

/**
 * An interface name (`IEC-62196-T2-F-CABLE`) as a connector standard and,
 * where the name says it, whether the plug is a socket or a cable.
 */
function plugOf(name: string | undefined): { standard: string; format?: "socket" | "cable" } {
  if (name === undefined) return { standard: "UNKNOWN" };
  const underscored = name.replace(/-/g, "_").toUpperCase();
  const suffix = underscored.match(CABLE_SUFFIX);
  const written = suffix?.[1] ?? underscored;
  const base = own(RENAMED, written) ?? written;
  const format = suffix === null ? undefined : suffix[2] === undefined ? "cable" : "socket";
  return {
    standard: STANDARDS.has(base) ? base : "UNKNOWN",
    ...(format === undefined ? {} : { format }),
  };
}

/** Plugs that carry direct current only: no alternating current mode of the point is theirs. */
const DC_PLUGS: ReadonlySet<string> = new Set([
  "CHADEMO",
  "GBT_DC",
  "IEC_62196_T1_COMBO",
  "IEC_62196_T2_COMBO",
  "MCS",
]);

/** A charging mode name (`Mode3-AC-3p`, `Mode4-DC`) as its IEC 61851-1 mode and power type. */
function modeOf(name: string | undefined): { mode?: ChargingMode; powerType?: PowerType } {
  const m = name?.match(/^Mode([1-4])-(AC-([13])p|DC)$/i);
  if (m === null || m === undefined) return {};
  const powerType: PowerType =
    m[3] === undefined ? "DC" : m[3] === "1" ? "AC_1_PHASE" : "AC_3_PHASE";
  return { mode: `mode${m[1]}` as ChargingMode, powerType };
}

interface Price {
  /** Undefined for a row of words alone. */
  price?: number;
  unit?: string;
  literal?: string;
  ts?: string;
}

interface Dynamic {
  availability?: number;
  occupancy?: number;
  ts?: string;
  prices: Price[];
}

function dynamicOf(rows: Raw[]): Map<string, Dynamic> {
  const byPoint = new Map<string, Dynamic>();
  for (const row of rows) {
    const id = text(row["point_id"]);
    if (id === undefined) continue;
    const status = isRecord(row["status"]) ? row["status"] : {};
    const prices = (Array.isArray(row["prices"]) ? row["prices"] : [])
      .filter(isRecord)
      .map((p): Price => {
        const price = Number(text(p["price"])?.replace(",", "."));
        const unit = text(p["unit"])?.toLowerCase();
        const literal = text(p["literal"]);
        const ts = text(p["ts"]);
        return {
          ...(Number.isFinite(price) && price >= 0 ? { price } : {}),
          ...(unit === undefined ? {} : { unit }),
          ...(literal === undefined ? {} : { literal }),
          ...(ts === undefined ? {} : { ts }),
        };
      });
    const availability = Number(status["availability"]);
    const occupancy = Number(status["status"]);
    const ts = text(status["ts"]);
    byPoint.set(id, {
      ...(Number.isFinite(availability) && status["availability"] !== null ? { availability } : {}),
      ...(Number.isFinite(occupancy) && status["status"] !== null ? { occupancy } : {}),
      ...(ts === undefined ? {} : { ts }),
      prices,
    });
  }
  return byPoint;
}

/**
 * The points of `dynamic.json`, on a full and a status-only poll alike. A file
 * served without a single status would end every stored reading, so it is an
 * error and they stay.
 */
function dynamicFile(payloads: FeedPayloads): Map<string, Dynamic> {
  const dynamic = dynamicOf(rowsOf(payloads["status"]));
  const states = [...dynamic.values()].some((d) => d.availability !== undefined);
  if (payloads["status"] !== undefined && !states) throw new Error("EIPA: no records in status");
  return dynamic;
}

/**
 * A point "niedostępne" (not available operationally) is inoperative, which
 * says nothing of it being broken; an available point is free or occupied.
 */
function statusOf(d: Dynamic): EvseStatus {
  if (d.availability === 0) return "inoperative";
  if (d.occupancy === 1) return "available";
  if (d.occupancy === 0) return "occupied";
  return "unknown";
}

/** An operating point's occupancy written as a code the reader does not list. */
const unlistedOccupancy = (d: Dynamic) =>
  d.availability !== 0 && d.occupancy !== undefined && d.occupancy !== 0 && d.occupancy !== 1;

const trimmed = (n: number) => String(Math.round(n * 1e6) / 1e6);

/** The words of a one-off fee, which the register's units (`kWh`, `min`) cannot name. */
const START_FEE = "Opłata startowa";
const FREE = /bezpłatn|0,00/i;
/** A price per kilowatt-hour no charger asks: a decimal separator left out (`163.00`). */
const MAX_PER_KWH = 50;

/** An amount per kilowatt-hour or minute the operator's words name (`0.50 zł/min`, `1,27 PLN/kWh`). */
const NAMED_AMOUNT = {
  kwh: /(\d+(?:[.,]\d+)?)\s*(?:zł|PLN)\s*\/\s*kWh/gi,
  min: /(\d+(?:[.,]\d+)?)\s*(?:zł|PLN)\s*\/\s*min/gi,
};

/** Whether a price's words name only other amounts for its unit: which one holds is unknown. */
function contradicted(p: Price): boolean {
  if (p.unit !== "kwh" && p.unit !== "min") return false;
  const named = [...(p.literal ?? "").matchAll(NAMED_AMOUNT[p.unit])].map((m) =>
    Number(m[1]?.replace(",", ".")),
  );
  return named.length > 0 && !named.includes(p.price ?? Number.NaN);
}

const priceText = (p: Price) => {
  // A 0 per kilowatt-hour stands beside words on something else; per minute it is a free time.
  const amount =
    p.price === undefined || (p.price === 0 && p.unit !== "min") || contradicted(p)
      ? undefined
      : `${p.price.toFixed(2).replace(".", ",")} zł${p.unit === undefined ? "" : `/${p.unit === "kwh" ? "kWh" : p.unit}`}`;
  if (amount === undefined) return p.literal;
  return p.literal === undefined ? amount : `${amount} (${p.literal})`;
};

const textOf = (prices: readonly Price[]) =>
  [...new Set(prices.flatMap((p) => priceText(p) ?? []))].join("; ");

/**
 * The prices a point asks of drivers without a contract: an ad-hoc offer
 * where its energy price is certain, else the operator's list as text.
 *
 * - Some operators append prices to a point's list and never remove one. A
 *   list with more energy prices than the point has plugs, and than two, is such a history,
 *   and those written last are the current ones.
 * - Energy prices that still differ (one per plug, or by day and night) name
 *   no plug or hours a program can read: there is no offer. Nor is there one
 *   beside a price no charger asks, or one its own words contradict.
 * - A price of 0 is free charging only where the station's payment methods
 *   or the operator's words say so. Rows such as "Minimalna kwota sesji: 2,00
 *   zł" and "Punkt wyłączony z użytku" hold a 0 too.
 * - A price per minute does not say when it starts (ORLEN's 0,40 zł begins
 *   after 60 minutes or 12 hours), so it is part of the text, not a component.
 */
function pricesOf(
  d: Dynamic | undefined,
  plugs: number,
  freeCharging: boolean,
): { tariff: OcpiTariff } | { text: string } | undefined {
  if (d === undefined) return undefined;
  const isEnergy = (p: Price) => p.unit === "kwh" && p.price !== undefined;
  const written = d.prices.filter(isEnergy);
  const last = written
    .map((p) => p.ts ?? "")
    .sort()
    .at(-1);
  const newest =
    written.length > Math.max(plugs, 2) ? written.filter((p) => (p.ts ?? "") === last) : written;
  const listed = newest.filter((p) => (p.price ?? 0) <= MAX_PER_KWH);
  // "Bezpłatnie" alone beside a price above 0: whether charging is free is unknown.
  const freeAtAPrice = d.prices.some(
    (p) => isEnergy(p) && p.price !== 0 && /^bezpłatn\p{L}*$/iu.test(p.literal ?? ""),
  );
  const doubtful = listed.length < newest.length || freeAtAPrice || d.prices.some(contradicted);
  const free = (p: Price) =>
    p.price === 0 &&
    (p.literal === undefined ? freeCharging : FREE.test(p.literal) && !/minimaln/i.test(p.literal));
  const current = listed.filter((p) => p.price !== 0 || free(p));
  const amounts = [...new Set(current.map((p) => p.price ?? 0))];
  const rest = d.prices.filter(
    (p) => !isEnergy(p) && (p.price !== 0 || p.unit === "min" || p.literal !== undefined),
  );
  const said = listed.filter((p) => !current.includes(p));
  const [price] = amounts;
  if (price === undefined || amounts.length > 1 || doubtful) {
    const words = textOf([...current, ...said, ...rest]);
    return words === "" ? undefined : { text: words };
  }
  const start = rest.find((p) => p.unit === undefined && p.literal === START_FEE)?.price;
  const others = rest.filter((p) => p.price !== start || p.literal !== START_FEE);
  const notes = [
    ...new Set(current.flatMap((p) => p.literal ?? [])),
    ...(textOf([...said, ...others]) === "" ? [] : [textOf([...said, ...others])]),
  ].join("; ");
  const id = `adhoc-e${trimmed(price)}${start === undefined ? "" : `-f${trimmed(start)}`}`;
  return {
    tariff: {
      id:
        notes === "" ? id : `${id}-${createHash("sha256").update(notes).digest("hex").slice(0, 8)}`,
      currency: "PLN",
      type: "AD_HOC_PAYMENT",
      tax_included: "N/A",
      elements: [
        {
          price_components: [
            { type: "ENERGY", price },
            ...(start === undefined ? [] : [{ type: "FLAT", price: start }]),
          ],
        },
      ],
      ...(notes === ""
        ? {}
        : {
            tariff_alt_text: [{ language: notes.startsWith("See ") ? "en" : "pl", text: notes }],
          }),
    },
  };
}

/**
 * The dictionary's `station_authentication_method`: unlimited access; the
 * RFID cards (Mifare Classic and DESFire, Calypso, a phone's active RFID
 * chip); a PIN pad; an app; ISO 15118 by cable or wirelessly, plug and
 * charge; a voice call or text message, a charge started remotely. "Brak
 * dostępu", no access, is a station not open to the public, and a prepaid
 * card a means of payment (`PREPAID`).
 */
const AUTHENTICATION: Readonly<Record<string, (typeof AUTHENTICATION_METHODS)[number] | null>> = {
  "0": "none",
  "1": null,
  "2": "rfid",
  "4": "rfid",
  "8": "rfid",
  "16": "pin",
  "32": "app",
  "64": "rfid",
  "128": "plug_and_charge",
  "256": "plug_and_charge",
  "512": "remote",
  "1024": "remote",
  "8192": null,
};
const NO_ACCESS = "1";
const PREPAID = "8192";
/** "Bezpłatne ładowanie" among the payment methods. */
const FREE_CHARGING = "1";

/**
 * The dictionary's `station_payment_method`: unspecified; free; a contract
 * with the operator; a payment card; cash; a prepaid card; a fleet card, a
 * bank transfer and online payment, means the model names no further.
 */
const PAYMENTS: Readonly<Record<string, readonly (typeof PAYMENT_METHODS)[number][]>> = {
  "0": [],
  "1": ["free"],
  "2": ["membership"],
  "4": ["credit_card", "debit_card"],
  "8": ["cash"],
  "16": ["prepaid_card"],
  "32": ["other"],
  "64": ["other"],
  "128": ["other"],
};

/** A pool's or station's photos (`images`: `uri`, `thumbnail_uri`). */
function imagesOf(row: Raw, category: ImageCategory): ImageInput[] {
  return (Array.isArray(row["images"]) ? row["images"] : []).filter(isRecord).flatMap((image) => {
    const url = text(image["uri"]);
    const thumbnail = text(image["thumbnail_uri"]);
    return url === undefined
      ? []
      : [{ url, category, ...(thumbnail === undefined ? {} : { thumbnail }) }];
  });
}

const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap((v) => text(v) ?? []) : [];

/**
 * The pool's operating hours. Some operators cut a day into parts that meet
 * ("00:00" to "06:59", "07:00" to "21:59") or overlap: those are one period.
 */
function hoursOf(pool: Raw): string | undefined {
  const periods: WeeklyPeriod[] = (
    Array.isArray(pool["operating_hours"]) ? pool["operating_hours"] : []
  )
    .filter(isRecord)
    .flatMap((h) => {
      const day = Number(h["weekday"]);
      const from = text(h["from_time"]);
      const to = text(h["to_time"]);
      return from === undefined || to === undefined ? [] : [{ day, from, to }];
    });
  const joined: WeeklyPeriod[] = [];
  for (const p of periods.sort((a, b) => a.day - b.day || a.from.localeCompare(b.from))) {
    const before = joined.at(-1);
    if (before?.day === p.day && meets(before.to, p.from)) {
      if (p.to > before.to) before.to = p.to;
    } else joined.push({ ...p });
  }
  return osmOpeningHours(joined);
}

/** Whether a period from `from` starts before one to `to` is over, or the minute after. */
function meets(to: string, from: string): boolean {
  const minute = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
  return minute(from) - minute(to) <= 1;
}

/**
 * The EIPA reader files: pools (sites) with their stations (type E for
 * electric), a station's points (the charge points, each interface a
 * connector), the operator and dictionary tables, and `dynamic.json` with
 * each point's availability and ad-hoc prices. Prices are the point's, so
 * they become offers on the site that its connectors reference, or its text
 * where they cannot be told apart (`pricesOf`). The points of a suspended
 * station or a pool in one of its closures are temporarily closed and have no
 * live state. A pool without a charge point is no site. A pool or a
 * point without an id is malformed, a pool none of whose rows places it is
 * counted as such, and an interface the dictionary names outside the
 * connector standards is left unread and counted.
 */
export function parseEipa(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const pools = rowsOf(payloads["pools"]);
  const listed = rowsOf(payloads["stations"]);
  const stations = listed.filter((s) => text(s["type"])?.toUpperCase() === "E");
  const points = rowsOf(payloads["points"]);
  // A station or a point that does not say whose it is may leave any pool without one.
  const lacks = (fields: readonly string[]) => (row: Raw) =>
    fields.some((field) => text(row[field]) === undefined);
  recordSkipped(
    feed.id,
    "malformed",
    listed.filter(lacks(["type", "id", "pool_id"])).length +
      points.filter(lacks(["station_id"])).length,
  );
  const operators = new Map<string, Raw>();
  for (const o of rowsOf(payloads["operators"])) {
    const id = text(o["id"]);
    if (id !== undefined) operators.set(id, o);
  }
  // The one file without a `data` array: the document is the tables.
  const dictionary = (payloads["dictionary"] ?? []).map((body) =>
    readAnswer(body, "the EIPA dictionary", (doc) =>
      isRecord(doc) && Array.isArray(doc["connector_interface"]) ? doc : undefined,
    ),
  );
  const interfaces = dictionaryTable(dictionary, "connector_interface");
  const modes = dictionaryTable(dictionary, "charging_mode");
  const dynamic = dynamicFile(payloads);
  const unread = () => recordSkipped(feed.id, "unknown_value");
  // Only the pools make sites: a file served without its records would take
  // every plug, price or status from them, so it is an error and the stored data stays.
  const empty = Object.entries({ pools, stations, points })
    .filter(([role, rows]) => payloads[role] !== undefined && rows.length === 0)
    .map(([role]) => role);
  if (payloads["dictionary"] !== undefined && interfaces.size === 0) empty.push("dictionary");
  if (empty.length > 0) throw new Error(`EIPA: no records in ${empty.join(", ")}`);

  const stationsOf = new Map<string, Raw[]>();
  for (const station of stations) {
    const pool = text(station["pool_id"]);
    if (pool !== undefined) stationsOf.set(pool, [...(stationsOf.get(pool) ?? []), station]);
  }
  const pointsOf = new Map<string, Raw[]>();
  for (const point of points) {
    const station = text(point["station_id"]);
    if (station !== undefined) pointsOf.set(station, [...(pointsOf.get(station) ?? []), point]);
  }
  const equipped = stations.filter((s) => pointsOf.has(text(s["id"]) ?? "")).length;
  if (equipped * 2 < stations.length) {
    throw new Error(`EIPA: only ${equipped} of ${stations.length} stations have a point`);
  }

  const index: StatusIndexDraft = new Map();
  const seen = new Set<string>();
  for (const pool of pools) {
    const poolId = text(pool["id"]);
    if (poolId === undefined) {
      recordSkipped(feed.id, "malformed");
      continue;
    }
    // A station without a point offers no charging.
    const poolStations = stationsOf.get(poolId)?.filter((s) => pointsOf.has(text(s["id"]) ?? ""));
    if (poolStations === undefined || poolStations.length === 0 || seen.has(poolId)) continue;
    seen.add(poolId);
    let point = placeFromText(pool["latitude"], pool["longitude"]);
    for (const station of poolStations) {
      if (point !== undefined) break;
      point = placeFromText(station["latitude"], station["longitude"]);
    }
    if (point === undefined) {
      const written = [pool, ...poolStations].some(
        (row) => unplacedReason(row["latitude"], row["longitude"]) === "malformed",
      );
      recordUnread(feed.id, written ? "malformed" : "no_geometry", siteId(feed, poolId));
      continue;
    }

    // The pool's own operator fields, where the operator gave them for the pool, else the operator's.
    const operator = operators.get(text(pool["operator_id"]) ?? "");
    const operatorField = (field: string) =>
      text(pool[`operator_${field}`]) ?? text(operator?.[field]);
    const operatorName = operatorField("name");
    const operatorCode = text(operator?.["code"]);

    const closures = (Array.isArray(pool["closing_hours"]) ? pool["closing_hours"] : [])
      .filter(isRecord)
      .flatMap((c) => {
        const start = instantIn(ZONE, c["from_time"]);
        const end = instantIn(ZONE, c["to_time"]);
        return start === undefined || end === undefined ? [] : [{ start, end, open: false }];
      });
    const now = Date.parse(ctx.fetchedAt);
    const closed = closures.some((c) => Date.parse(c.start) <= now && now < Date.parse(c.end));
    // Closed by its operator, or ordered out of operation by UDT: its points
    // can still report themselves free.
    const outOfUse = (station: Raw) => closed || station["suspended"] === true;

    const evses: EvseInput[] = [];
    const tariffs = new Map<string, OcpiTariff>();
    const priceTexts = new Set<string>();
    let paid = false;
    for (const station of poolStations) {
      const stationPoint = placeFromText(station["latitude"], station["longitude"]);
      const stationImages = imagesOf(station, "equipment");
      const freeCharging = list(station["payment_methods"]).includes(FREE_CHARGING);
      for (const p of pointsOf.get(text(station["id"]) ?? "") ?? []) {
        const pointId = text(p["id"]);
        if (pointId === undefined) {
          countSkipped(feed.id, "malformed");
          continue;
        }
        const code = text(p["code"]);
        // The register writes its eMI3 ids with hyphens; the standard separator is `*`.
        const evseId = emi3Of(code?.replace(/-/g, "*"));
        const key = evseId ?? pointId;
        const d = dynamic.get(pointId);
        for (const { unit, price } of d?.prices ?? []) {
          if (unit !== undefined && !["kwh", "min"].includes(unit)) unread();
          if (unit === "kwh" && price !== undefined && price > 0) paid = true;
        }
        const plugs = (Array.isArray(p["connectors"]) ? p["connectors"] : [])
          .filter(isRecord)
          .reduce((n, c) => n + list(c["interfaces"]).length, 0);
        const prices = pricesOf(d, plugs, freeCharging);
        const tariff = prices !== undefined && "tariff" in prices ? prices.tariff : undefined;
        if (tariff !== undefined) tariffs.set(tariff.id, tariff);
        if (prices !== undefined && "text" in prices) priceTexts.add(prices.text);
        // The point's charging modes: which plug has which is told by the plug.
        const solutions = (Array.isArray(p["charging_solutions"]) ? p["charging_solutions"] : [])
          .filter(isRecord)
          .map((s) => {
            const id = text(s["mode"]);
            const name = id === undefined ? undefined : modes.get(id);
            const mode = modeOf(name);
            if (id !== undefined && mode.mode === undefined) unread();
            return mode;
          });
        const modesOf = (standard: string) => {
          const dc = solutions.filter((s) => s.powerType === "DC");
          const ac = solutions.filter((s) => s.powerType !== "DC");
          if (DC_PLUGS.has(standard)) return dc;
          return ac.length > 0 ? ac : dc;
        };
        const connectors: ConnectorInput[] = (Array.isArray(p["connectors"]) ? p["connectors"] : [])
          .filter(isRecord)
          .flatMap((entry, k) => {
            const kw = parsePowerKw(entry["power"]);
            const attached =
              typeof entry["cable_attached"] === "boolean" ? entry["cable_attached"] : undefined;
            return list(entry["interfaces"]).map((interfaceId): ConnectorInput => {
              const name = interfaces.get(interfaceId);
              const plug = plugOf(name);
              if (name !== undefined && plug.standard === "UNKNOWN") unread();
              const format =
                plug.format ?? (attached === undefined ? undefined : attached ? "cable" : "socket");
              const own = modesOf(plug.standard);
              const chargingModes = [...new Set(own.flatMap((s) => s.mode ?? []))];
              const powerTypes = [...new Set(own.flatMap((s) => s.powerType ?? []))];
              const powerType = powerTypes.length === 1 ? powerTypes[0] : undefined;
              return {
                id: `${k + 1}.${interfaceId}`,
                standard: plug.standard,
                ...(format === undefined ? {} : { format }),
                ...(powerType === undefined ? {} : { powerType }),
                ...(kw === undefined ? {} : { maxPowerKw: kw }),
                ...(chargingModes.length === 0 ? {} : { chargingModes }),
                ...(tariff === undefined ? {} : { tariffIds: [tariff.id] }),
              };
            });
          });
        evses.push({
          key,
          ...(evseId === undefined ? {} : { evseId }),
          ...(stationPoint === undefined ? {} : { position: stationPoint }),
          ...(stationImages.length === 0 ? {} : { images: stationImages }),
          ...(outOfUse(station) ? { lifecycle: "temporarily_closed" as const } : {}),
          connectors,
        });
        if (!outOfUse(station))
          indexStatus(index, pointId, { stationId: poolId, evseKey: key, point });
      }
    }

    const methods = poolStations.flatMap((s) => list(s["authentication_methods"]));
    const authentication = [
      ...new Set(
        methods.flatMap((a) => {
          const method = own(AUTHENTICATION, a);
          if (method === undefined) unread();
          return method ?? [];
        }),
      ),
    ];
    // "Bezpłatne" stands beside prices at many paid stations: a price says more.
    const payment = [
      ...new Set([
        ...poolStations.flatMap((s) =>
          list(s["payment_methods"]).flatMap((m) => {
            const means = own(PAYMENTS, m);
            if (means === undefined) unread();
            return means ?? [];
          }),
        ),
        ...(methods.includes(PREPAID) ? (["prepaid_card"] as const) : []),
      ]),
    ].filter((means) => means !== "free" || !paid);
    const osm = hoursOf(pool);
    const accessibility = text(pool["accessibility"]);
    const province = poolStations
      .map((s) => (isRecord(s["location"]) ? text(s["location"]["province"]) : undefined))
      .find((p) => p !== undefined);
    const images = imagesOf(pool, "site");
    const website = operatorField("website");
    const phone = operatorField("phone");
    const input: SiteInput = {
      stationId: poolId,
      point,
      lang: "pl",
      name: text(pool["name"]),
      ...(operatorName === undefined
        ? {}
        : {
            operator: {
              name: operatorName,
              ...(website === undefined ? {} : { website }),
              ...(phone === undefined ? {} : { phone }),
              ...(operatorCode === undefined
                ? {}
                : { ids: [{ scheme: "cpo", id: operatorCode, authority: feed.id }] }),
            },
          }),
      address: {
        street: text(pool["street"]),
        houseNumber: [text(pool["house_number"]), text(pool["house_number_addition"])]
          .filter((v) => v !== undefined)
          .join(""),
        postalCode: text(pool["postal_code"]),
        city: text(pool["city"]),
        region: province,
      },
      ...(accessibility === undefined ? {} : { directions: [{ lang: "pl", text: accessibility }] }),
      ...(osm === undefined ? {} : { openingHoursOsm: osm }),
      ...(closures.length === 0 ? {} : { openingExceptions: closures }),
      ...(methods.includes(NO_ACCESS) ? { audience: "private" as const } : {}),
      ...(authentication.length === 0 ? {} : { authentication }),
      ...(payment.length === 0 ? {} : { payment }),
      ...(images.length === 0 ? {} : { images }),
      ...(priceTexts.size === 0 ? {} : { tariffText: [...priceTexts].join("\n") }),
      ...(poolStations.every(outOfUse) ? { lifecycle: "temporarily_closed" as const } : {}),
      evses,
    };
    out.features.push(siteDraft(feed, input, ctx.fetchedAt));
    for (const tariff of tariffs.values()) {
      const offer = tariffDraft(feed, poolId, tariff, {
        fetchedAt: ctx.fetchedAt,
        point,
      });
      if (offer !== undefined) out.offers.push(offer);
    }
  }
  out.statusIndex = index;
  out.observations = eipaStatusReadings(feed, dynamic, index, ctx).observations;
  return out;
}

/**
 * A reading per indexed point of `dynamic.json`, as of its status time (`ts`),
 * and none when that lies more than 30 days back; a point the index does not
 * hold is rejected, and an occupancy code the reader does not list is read
 * as unknown and counted. Its prices are the full parse's: they change offers.
 */
function eipaStatusReadings(
  feed: ChargingReaderFeed,
  dynamic: ReadonlyMap<string, Dynamic>,
  index: StatusIndex,
  ctx: ParseContext,
): StatusOutput {
  const reader = statusReader(feed, ctx);
  for (const [pointId, d] of dynamic) {
    const subjects = subjectsOf(index, pointId);
    if (subjects.length === 0) {
      reader.reject();
      continue;
    }
    const at = instantIn(ZONE, d.ts);
    if (!statusIsLive(at, ctx.fetchedAt)) continue;
    if (d.availability === undefined && d.occupancy === undefined) continue;
    if (unlistedOccupancy(d)) recordSkipped(feed.id, "unknown_value");
    for (const subject of subjects) reader.read(subject, statusOf(d), at);
  }
  return reader.output();
}

/** The status-only reading of the reader's `dynamic.json`. */
export function parseEipaStatus(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  return eipaStatusReadings(feed, dynamicFile(payloads), index, ctx);
}
