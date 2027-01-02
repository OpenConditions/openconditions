import {
  countSkipped,
  emptyParseOutput,
  type FeedPayloads,
  keepStored,
  listAt,
  type ParseContext,
  type ParseOutput,
  readAnswer,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import { haversineMetres } from "@openconditions/model";
import type { OcpiTariff } from "@openconditions/ocpi";
import { SAME_SITE_METRES } from "../colocate.js";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { compareIds, reserveKey, siteId } from "../records.js";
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

/** The price types the live file and the guide use, in lower case. */
const PRICE_TYPES: Readonly<Record<string, { id: string; type: string }>> = {
  kwh: { id: "kWh", type: "ENERGY" },
  h: { id: "h", type: "TIME" },
  // Free charging is a flat price of zero.
  free: { id: "free", type: "FLAT" },
};

/** What a plug's price is for, in lower case and without its currency sign. */
const priceTypeOf = (plug: Raw): string | undefined =>
  text(plug["priceType"])
    ?.replace(/^\$\s*\/\s*/, "")
    .toLowerCase();

/**
 * A plug type's price as a tariff: per kWh an energy price, per hour a time
 * price, free a flat price of zero, in Singapore dollars including GST as the
 * guide states. Undefined for a price or unit it cannot read, and for a free
 * plug with a price.
 */
function tariffOf(plug: Raw): OcpiTariff | undefined {
  const unit = priceTypeOf(plug);
  const known = unit !== undefined && Object.hasOwn(PRICE_TYPES, unit) ? PRICE_TYPES[unit] : null;
  if (!known) return undefined;
  const free = known.type === "FLAT";
  const written = text(plug["price"]);
  const price = written === undefined && free ? 0 : Number(written);
  if (!Number.isFinite(price) || price < 0 || (free && price !== 0)) return undefined;
  return {
    id: free ? known.id : `${known.id}-${trimmed(price)}`,
    currency: "SGD",
    tax_included: "YES",
    elements: [{ price_components: [{ type: known.type, price }] }],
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
  return readAnswer(body, "the batch file", (doc) => {
    if (Array.isArray(doc)) return { stations: doc };
    if (!isRecord(doc)) return undefined;
    const inner = isRecord(doc["value"]) ? doc["value"] : doc;
    const stations = listAt(inner["evLocationsData"] ?? inner["value"], "the batch file");
    const updatedAt = instantIn(ZONE, inner["LastUpdatedTime"] ?? doc["LastUpdatedTime"]);
    return { stations, ...(updatedAt === undefined ? {} : { updatedAt }) };
  });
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

/** One record of a station, placed and identified. */
interface Part {
  id: string;
  point: [number, number];
  postalCode?: string;
  record: Raw;
  updatedAt?: string;
}

/** One station: the first of its records in a fixed order, with the chargers of every part. */
interface Station extends Part {
  chargers: Raw[];
}

/** Whether every part stands where the others do. */
const oneSite = (parts: readonly Part[]) =>
  parts.every((a) => parts.every((b) => haversineMetres(a.point, b.point) <= SAME_SITE_METRES));

/** Rows in the order of the texts `fieldsOf` reads from them, whatever order the file has. */
function inOrder<T>(rows: readonly T[], fieldsOf: (row: T) => readonly unknown[]): T[] {
  const keyed = rows.map((row) => ({
    row,
    key: fieldsOf(row)
      .map((value) => text(value) ?? "")
      .join("\n"),
  }));
  return keyed.sort((a, b) => compareIds(a.key, b.key)).map(({ row }) => row);
}

/**
 * The placed stations of the batch files; what cannot be kept is counted.
 * Records that share an id, stated or derived, are one location listed in
 * parts when they stand at one place. Records apart are not: a position is
 * then wrong, and since nothing tells which, none is kept. The order of the
 * records and of their chargers changes nothing.
 */
function stationsOf(feed: ChargingReaderFeed, bodies: readonly Buffer[]): Station[] {
  const byId = new Map<string, Part[]>();
  for (const { stations, updatedAt } of bodies.map(batchOf)) {
    for (const record of stations) {
      if (!isRecord(record)) {
        recordSkipped(feed.id, "malformed");
        continue;
      }
      // `longtitude` is the guide's own spelling.
      const [lat, lon] = [record["latitude"], record["longtitude"] ?? record["longitude"]];
      const point = placeFromText(lat, lon);
      const statedId = text(record["locationId"]);
      if (point === undefined) {
        const chargers = listOf(record["chargingPoints"]);
        // Its sites are named after the operators of its chargers as well.
        const named =
          Array.isArray(record["chargingPoints"]) &&
          chargers.every((c) => c["operator"] == null || typeof c["operator"] === "string");
        recordUnread(
          feed.id,
          unplacedReason(lat, lon),
          statedId === undefined || !named
            ? undefined
            : siteIdsOf(feed, { id: statedId, chargers }),
        );
        continue;
      }
      // The location id ends in the six-digit postal code.
      const postalCode = postalCodeOf(record) ?? statedId?.match(/(\d{6})$/)?.[1];
      const id = statedId ?? derivedId(point[0], postalCode);
      if (id === undefined) {
        recordSkipped(feed.id, "malformed");
        continue;
      }
      const part: Part = {
        id,
        point,
        ...(postalCode === undefined ? {} : { postalCode }),
        record,
        ...(updatedAt === undefined ? {} : { updatedAt }),
      };
      const known = byId.get(id);
      if (known === undefined) byId.set(id, [part]);
      else known.push(part);
    }
  }
  return [...byId.values()].flatMap((listed) => {
    const parts = inOrder(listed, ({ updatedAt, point, record }) => [
      updatedAt,
      ...point,
      record["name"],
      record["address"],
    ]);
    const [first] = parts;
    if (first === undefined) return [];
    const chargers = parts.flatMap((p) => listOf(p.record["chargingPoints"]));
    if (!oneSite(parts)) {
      countSkipped(feed.id, "malformed", parts.length);
      keepStored(feed.id, siteIdsOf(feed, { id: first.id, chargers }), parts.length);
      return [];
    }
    // A status is left out, so that a change of status moves no charger.
    const ordered = inOrder(chargers, (charger) => [
      charger["operator"],
      charger["position"],
      charger["name"],
      charger["operatingHours"] ?? charger["operationHours"],
      pointsOf(charger)
        .map(({ key }) => key)
        .sort()
        .join(),
    ]);
    return [{ ...first, chargers: ordered }];
  });
}

/** A charge point, with every row that names it and the plugs it has. */
interface Point {
  key: string;
  rows: Raw[];
  plugs: Raw[];
}

/**
 * A charger's charge points, one per evId. The live file lists the evIds
 * under each plug type, so a point has the plugs that name it; the guide
 * lists them beside the plug types, so each point has them all. A charger
 * without evIds is the charge point itself.
 */
function pointsOf(charger: Raw): Point[] {
  const plugs = listOf(charger["plugTypes"]);
  const points = new Map<string, Point>();
  const add = (evIds: unknown, own: readonly Raw[]) => {
    for (const row of listOf(evIds)) {
      const key = text(row["evCpId"]) ?? text(row["id"]);
      if (key === undefined) continue;
      const known = points.get(key);
      if (known === undefined) points.set(key, { key, rows: [row], plugs: [...own] });
      else {
        known.rows.push(row);
        known.plugs.push(...own.filter((plug) => !known.plugs.includes(plug)));
      }
    }
  };
  add(charger["evIds"], plugs);
  for (const plug of plugs) add(plug["evIds"], [plug]);
  if (points.size > 0) return [...points.values()];
  return [{ key: text(charger["id"]) ?? "", rows: [charger], plugs }];
}

/** One operator's chargers at a location. */
interface Site {
  id: string;
  operator?: string;
  chargers: Raw[];
}

const operatorOf = (charger: Raw) => text(charger["operator"])?.replace(/\s+/g, " ");

/**
 * A location's sites, one per operator, as a site has one operator:
 * `<location id>,<operator>`, and the location id for chargers that name none.
 * A charger's site follows from its own operator alone, also where that is the
 * only one, so an operator that comes or goes changes no other's site.
 */
function sitesOf(station: Pick<Station, "id" | "chargers">): Site[] {
  const sites = new Map<string, Site>();
  for (const charger of station.chargers) {
    const operator = operatorOf(charger);
    const id = operator === undefined ? station.id : `${station.id},${operator}`;
    const known = sites.get(id);
    if (known !== undefined) known.chargers.push(charger);
    else {
      sites.set(id, { id, ...(operator === undefined ? {} : { operator }), chargers: [charger] });
    }
  }
  return [...sites.values()].sort((a, b) => compareIds(a.id, b.id));
}

/** What the sites of a location are stored under. */
const siteIdsOf = (feed: ChargingReaderFeed, station: Pick<Station, "id" | "chargers">) =>
  sitesOf(station).map(({ id }) => siteId(feed, id));

/** `AC` or `DC`: a plug's `current` in the live file, its `powerRating` in the guide. */
function currentOf(plug: Raw): "ac" | "dc" | undefined {
  const rating = (text(plug["current"]) ?? text(plug["powerRating"]))?.toLowerCase();
  return rating === "ac" || rating === "dc" ? rating : undefined;
}

/**
 * A charge point's plug types with an id each. The file numbers none, so the
 * type names it (`type-2`), and neither the order of the list nor another type
 * changes an id. Plugs of one type are numbered from the second on
 * (`type-2-2`), in the order of what else the file says of them.
 */
function identified(plugs: readonly Raw[]): [id: string, plug: Raw][] {
  const rank = (plug: Raw) =>
    ["current", "powerRating", "chargingSpeed", "priceType", "price"]
      .map((field) => text(plug[field]) ?? "")
      .join("\n");
  const byName = new Map<string, Raw[]>();
  for (const plug of plugs) {
    const slug = text(plug["plugType"])
      ?.toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const name = slug || "plug";
    byName.set(name, [...(byName.get(name) ?? []), plug]);
  }
  const taken = new Set(byName.keys());
  return [...byName].flatMap(([name, same]) =>
    same
      .sort((a, b) => compareIds(rank(a), rank(b)))
      .map((plug, i): [string, Raw] => [
        i === 0 ? name : reserveKey(taken, `${name}-${i + 1}`),
        plug,
      ]),
  );
}

/** What one listing of a connector says of it. */
interface PlugReading {
  standard: string;
  current?: "ac" | "dc";
  maxPowerKw?: number;
  /** The price as written, to compare also one that cannot be read. */
  price?: string;
  tariff?: OcpiTariff;
}

function readPlug(feed: ChargingReaderFeed, plug: Raw): PlugReading {
  const tariff = tariffOf(plug);
  const written = [text(plug["price"]), text(plug["priceType"])];
  const price =
    tariff?.id ?? (written.some((t) => t !== undefined) ? written.join(" ") : undefined);
  const current = currentOf(plug);
  // The live file writes the kW as `powerRating`, the guide as `chargingSpeed`.
  const kw = parsePowerKw(plug["chargingSpeed"]) ?? parsePowerKw(plug["powerRating"]);
  const name = text(plug["plugType"]);
  const standard = standardOf(name);
  if (name !== undefined && standard === "UNKNOWN") recordSkipped(feed.id, "unknown_value");
  const priceType = priceTypeOf(plug);
  if (priceType !== undefined && !Object.hasOwn(PRICE_TYPES, priceType)) {
    recordSkipped(feed.id, "unknown_value");
  }
  return {
    standard,
    ...(current === undefined ? {} : { current }),
    ...(kw === undefined ? {} : { maxPowerKw: kw }),
    ...(price === undefined ? {} : { price }),
    ...(tariff === undefined ? {} : { tariff }),
  };
}

/** A charge point as all of one operator's chargers list it. */
interface ListedPoint {
  key: string;
  position?: string;
  statuses: Set<EvseStatus>;
  /** By connector id, what each listing says of it. */
  plugs: Map<string, PlugReading[]>;
}

/**
 * A named operator takes precedence over an unnamed listing of the same point.
 * Never transfer data between listings. Withhold the point if two named
 * operators claim it, and count the inconsistent id once in either case.
 */
function pointOwners(feed: ChargingReaderFeed, sites: Site[]): Map<string, Site | null> {
  const owners = new Map<string, Site | null>();
  const inconsistent = new Set<string>();
  if (sites.length < 2) return owners;
  for (const site of sites) {
    for (const charger of site.chargers) {
      for (const { key } of pointsOf(charger)) {
        if (!key) continue;
        const id = evseKey(key);
        const owner = owners.get(id);
        if (owner === site || owner === null) continue;
        if (owner) inconsistent.add(id);
        if (!owner?.operator) owners.set(id, site);
        else if (site.operator) owners.set(id, null);
      }
    }
  }
  if (inconsistent.size) countSkipped(feed.id, "malformed", inconsistent.size);
  return owners;
}

function listedPoints(
  feed: ChargingReaderFeed,
  locationId: string,
  site: Site,
  owners: Map<string, Site | null>,
): Map<string, ListedPoint> {
  const points = new Map<string, ListedPoint>();
  const groups = site.chargers.map((charger) => ({ charger, listings: pointsOf(charger) }));
  // Reserve explicit keys first. Number unnamed chargers within this operator only.
  const taken = new Set(groups.flatMap(({ listings }) => listings.map(({ key }) => evseKey(key))));
  let unnamed = 0;
  for (const { charger, listings } of groups) {
    // The guide's points share their charger's plugs: each is read once.
    const readings = new Map<Raw, PlugReading>();
    const position = text(charger["position"]);
    for (const { key: stated, rows, plugs } of listings) {
      const owner = stated ? owners.get(evseKey(stated)) : undefined;
      if (owner !== undefined && owner !== site) continue;
      const key = stated || reserveKey(taken, evseKey(`${locationId}-${++unnamed}`));
      const point = points.get(evseKey(key)) ?? {
        key,
        ...(position === undefined ? {} : { position }),
        statuses: new Set(),
        plugs: new Map(),
      };
      points.set(evseKey(key), point);
      for (const row of rows) {
        const state =
          typeof row["status"] === "string" ? row["status"].trim() : text(row["status"]);
        if (state === undefined) continue;
        const status = Object.hasOwn(STATES, state) ? STATES[state] : undefined;
        if (status === undefined) recordSkipped(feed.id, "unknown_value");
        else point.statuses.add(status);
      }
      for (const [id, plug] of identified(plugs)) {
        const reading = readings.get(plug) ?? readPlug(feed, plug);
        readings.set(plug, reading);
        point.plugs.set(id, [...(point.plugs.get(id) ?? []), reading]);
      }
    }
  }
  return points;
}

/** The values the listings give, each once; several are a dispute. */
const claims = <K extends keyof PlugReading>(readings: readonly PlugReading[], field: K) => [
  ...new Set(readings.flatMap((reading) => reading[field] ?? [])),
];

/**
 * A connector as its listings agree on it, without what they dispute. A
 * listing that leaves a value out disputes nothing.
 */
function agreedConnector(id: string, readings: readonly PlugReading[]) {
  const [currents, powers, prices] = [
    claims(readings, "current"),
    claims(readings, "maxPowerKw"),
    claims(readings, "price"),
  ];
  const [current] = currents;
  const [maxPowerKw] = powers;
  const tariff =
    prices.length === 1 ? readings.find((r) => r.tariff !== undefined)?.tariff : undefined;
  const connector: ConnectorInput = {
    id,
    standard: readings[0]?.standard ?? "UNKNOWN",
    ...(current === undefined || currents.length > 1 ? {} : { current }),
    ...(maxPowerKw === undefined || powers.length > 1 ? {} : { maxPowerKw }),
    ...(tariff === undefined ? {} : { tariffIds: [tariff.id] }),
  };
  const disputed = [currents, powers, prices].some((values) => values.length > 1);
  return { connector, tariff, disputed };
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
 * Prices include GST. Each operator at a location has its own site. The live
 * file and the guide use different field names. The parser reads both.
 * A location that has no id and no postal code to
 * make one from is malformed; one without a position, or with one that places
 * nothing, is counted as such. A location or a point listed again is one: what
 * its listings disagree on (a status, a price, a power) is left out, whichever
 * comes first, and the point counted as malformed. A plug type or a status the
 * guide does not list is left unread and counted.
 */
export function parseLta(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  for (const station of stationsOf(feed, payloads["main"] ?? [])) {
    const { point, postalCode, record, updatedAt } = station;
    const live = statusIsLive(updatedAt, ctx.fetchedAt);
    const sites = sitesOf(station);
    if (sites.length === 0) recordSkipped(feed.id, "malformed");
    const owners = pointOwners(feed, sites);
    for (const site of sites) {
      const { id: stationId, operator, chargers } = site;
      const own = listedPoints(feed, station.id, site, owners);
      if (own.size === 0) continue;
      const tariffs = new Map<string, OcpiTariff>();
      const evses: EvseInput[] = [];
      for (const [, { key, position, statuses, plugs }] of own) {
        const agreed = [...plugs].map(([id, readings]) => agreedConnector(id, readings));
        for (const { tariff } of agreed) if (tariff !== undefined) tariffs.set(tariff.id, tariff);
        if (statuses.size > 1 || agreed.some(({ disputed }) => disputed)) {
          countSkipped(feed.id, "malformed");
        }
        evses.push({
          key,
          ...(position === undefined ? {} : { physicalReference: position }),
          connectors: agreed.map(({ connector }) => connector),
        });
      }

      const address = text(record["address"]);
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
      for (const [key, { statuses }] of own) {
        const [status] = statuses;
        if (status === undefined || statuses.size > 1 || !live) continue;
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
  }
  return out;
}
