import { Buffer } from "node:buffer";
import type {
  OcpiAdditionalGeoLocation,
  OcpiBusinessDetails,
  OcpiConnector,
  OcpiDisplayText,
  OcpiEnergyMix,
  OcpiEvse,
  OcpiEvseParking,
  OcpiExceptionalPeriod,
  OcpiImage,
  OcpiLocation,
  OcpiOpeningTimes,
  OcpiParking,
  OcpiPrice,
  OcpiPriceComponent,
  OcpiRegularHours,
  OcpiRestrictions,
  OcpiStatusSchedule,
  OcpiTariff,
  OcpiTariffElement,
} from "./types.js";

export type RawRecord = Record<string, unknown>;

/**
 * A record the decoders cannot turn into a wire type without inventing data:
 * one without usable coordinates (`no_geometry`), or one that breaks OCPI's
 * own rules (`malformed`). A body that is no list at all is `malformed` too.
 */
export class OcpiDecodeError extends Error {
  readonly reason: "malformed" | "no_geometry";

  constructor(message: string, reason: "malformed" | "no_geometry" = "malformed") {
    super(message);
    this.name = "OcpiDecodeError";
    this.reason = reason;
  }
}

export function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A non-empty trimmed string; numbers are read as their decimal text. */
export function text(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** A finite number; numeric strings (`"0.3800"`) are read as numbers. */
export function num(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value.trim().replace(",", "."));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Optional lists omit unreadable entries and disappear when no entries remain. */
function optionalList<T>(decode: (value: unknown) => T | undefined) {
  return (value: unknown): T[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const list = value.map(decode).filter((entry): entry is T => entry !== undefined);
    return list.length > 0 ? list : undefined;
  };
}

const textList = optionalList(text);

function drop<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_LIST = 0x5b;
const CLOSE_LIST = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;

const isSpace = (byte: number | undefined) =>
  byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

const notJson = (detail: string) => new OcpiDecodeError(`not JSON: ${detail}`);

function skipSpace(bytes: Buffer, from: number): number {
  let at = from;
  while (isSpace(bytes[at])) at++;
  return at;
}

/** The end of the string that opens at `from`, its closing quote included. */
function stringEnd(bytes: Buffer, from: number): number {
  for (let at = from + 1; at < bytes.length; at++) {
    const byte = bytes[at];
    if (byte === BACKSLASH) at++;
    else if (byte === QUOTE) return at + 1;
  }
  throw notJson("unterminated string");
}

const BYTE_ORDER_MARK = Buffer.from("\uFEFF");

/** Where a body's JSON starts: after the byte order mark some publishers write, which is none of it. */
export const startOf = (bytes: Buffer): number =>
  bytes.subarray(0, BYTE_ORDER_MARK.length).equals(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK.length : 0;

/**
 * The end of the value that starts at `from`. It only balances brackets
 * outside strings: `JSON.parse` of the span then says whether it is JSON.
 */
function valueEnd(bytes: Buffer, from: number): number {
  let depth = 0;
  for (let at = from; at < bytes.length; at++) {
    const byte = bytes[at];
    if (byte === QUOTE) {
      at = stringEnd(bytes, at) - 1;
      if (depth === 0) return at + 1;
    } else if (byte === OPEN_LIST || byte === OPEN_OBJECT) {
      depth++;
    } else if (byte === CLOSE_LIST || byte === CLOSE_OBJECT) {
      if (depth === 0) return at;
      if (--depth === 0) return at + 1;
    } else if (depth === 0 && (byte === COMMA || isSpace(byte))) {
      return at;
    }
  }
  if (depth > 0) throw notJson("unterminated list or object");
  return bytes.length;
}

function parseSpan(bytes: Buffer, start: number, end: number): unknown {
  try {
    return JSON.parse(bytes.toString("utf8", start, end));
  } catch (error) {
    throw notJson((error as Error).message);
  }
}

/**
 * Where the next entry of the list or object at `at` starts, or -1 past its
 * end; `first` before its first entry, which no comma precedes.
 */
function nextEntry(bytes: Buffer, from: number, close: number, first: boolean): number {
  const at = skipSpace(bytes, from);
  if (bytes[at] === close) return -1;
  if (first) return at;
  if (bytes[at] !== COMMA) throw notJson(`expected a comma at byte ${at}`);
  return skipSpace(bytes, at + 1);
}

function expectEnd(bytes: Buffer, from: number): void {
  const at = skipSpace(bytes, from);
  if (at < bytes.length) throw notJson(`unexpected content at byte ${at}`);
}

/** The spans of an envelope's members by name; as in `JSON.parse`, a repeated name's last one stands. */
function envelopeMembers(bytes: Buffer, open: number): Map<string, [start: number, end: number]> {
  const members = new Map<string, [start: number, end: number]>();
  let end = open + 1;
  for (
    let at = nextEntry(bytes, end, CLOSE_OBJECT, true);
    at !== -1;
    at = nextEntry(bytes, end, CLOSE_OBJECT, false)
  ) {
    if (bytes[at] !== QUOTE) throw notJson(`expected a member name at byte ${at}`);
    const nameEnd = stringEnd(bytes, at);
    const colon = skipSpace(bytes, nameEnd);
    if (bytes[colon] !== COLON) throw notJson(`expected a colon at byte ${colon}`);
    const start = skipSpace(bytes, colon + 1);
    end = valueEnd(bytes, start);
    const name = String(parseSpan(bytes, at, nameEnd));
    const repeated = members.get(name);
    if (repeated !== undefined) parseSpan(bytes, ...repeated);
    members.set(name, [start, end]);
  }
  expectEnd(bytes, skipSpace(bytes, end) + 1);
  return members;
}

/** One record of a list body, with the bytes of its JSON to read it from again. */
export interface OcpiListEntry<T> {
  value: T;
  /** A view of the payload, which it keeps alive. */
  bytes: Buffer;
}

/** Parses the entries of the list that opens at `open` one by one, and returns the list's end. */
function* listEntries<T>(bytes: Buffer, open: number): Generator<OcpiListEntry<T>, number> {
  let end = open + 1;
  for (
    let at = nextEntry(bytes, end, CLOSE_LIST, true);
    at !== -1;
    at = nextEntry(bytes, end, CLOSE_LIST, false)
  ) {
    end = valueEnd(bytes, at);
    yield { value: parseSpan(bytes, at, end) as T, bytes: bytes.subarray(at, end) };
  }
  return skipSpace(bytes, end) + 1;
}

/**
 * The records of a list body, parsed one at a time so a national register
 * is never on the heap whole: a bare array, an OCPI `{data: [...]}` envelope
 * or an OCPDB `{items: [...]}` page. An envelope's failure status throws
 * before its first record; a body that is not JSON throws where it breaks,
 * which can be after some records, so a caller keeps none until the end.
 * `lists` are the members that may hold the list, for an envelope of another kind.
 */
export function* ocpiListEntries<T>(
  payload: Buffer,
  lists: readonly string[] = ["data", "items"],
): Generator<OcpiListEntry<T>, void> {
  const open = skipSpace(payload, startOf(payload));
  if (payload[open] === OPEN_LIST) {
    expectEnd(payload, yield* listEntries<T>(payload, open));
    return;
  }
  if (payload[open] !== OPEN_OBJECT) {
    parseSpan(payload, open, payload.length);
    throw new OcpiDecodeError("the body is neither a list nor an envelope");
  }
  const members = envelopeMembers(payload, open);
  const list = lists.find((name) => {
    const span = members.get(name);
    return span !== undefined && payload[span[0]] === OPEN_LIST;
  });
  const rest = new Map<string, unknown>();
  for (const [name, span] of members) {
    if (name !== list) rest.set(name, parseSpan(payload, ...span));
  }
  const status = rest.get("status_code");
  if (typeof status === "number" && (status < 1000 || status >= 2000)) {
    throw new OcpiDecodeError(
      `OCPI status ${status}: ${text(rest.get("status_message")) ?? "failure"}`,
    );
  }
  const span = list === undefined ? undefined : members.get(list);
  if (span === undefined) {
    throw new OcpiDecodeError(`the envelope carries no list in ${lists.join(" or ")}`);
  }
  yield* listEntries<T>(payload, span[0]);
}

/** Decodes a list body whole; {@link ocpiListEntries} reads a large one record by record. */
export function decodeOcpiList<T>(payload: Buffer): T[] {
  return Array.from(ocpiListEntries<T>(payload), (entry) => entry.value);
}

/** The eMI3 id in its separator-free upper-case form. */
export function normaliseEmi3(id: string): string {
  return id.replace(/[*\s]/g, "").toUpperCase();
}

const WEEKDAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];

function parseWatts(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  // Trim boundary whitespace once so an absent unit cannot repartition it.
  const match = /^(\d+(?:[.,]\d+)?)(?:\s*(kw|w))?$/i.exec(value.trim());
  if (!match) return undefined;
  const amount = Number(match[1]?.replace(",", "."));
  const watts = match[2]?.toLowerCase() === "kw" ? amount * 1000 : amount;
  return Number.isFinite(watts) && watts > 0 ? watts : undefined;
}

/**
 * The connector's maximum power in kW: the published figure, else
 * voltage x amperage x phases when all three are known (3 phases for
 * `AC_3_PHASE`, otherwise 1), else undefined.
 */
export function connectorPowerKw(connector: OcpiConnector): number | undefined {
  const kw = (watts: number) => (Number.isFinite(watts) ? Math.round(watts) / 1000 : undefined);
  if (connector.max_electric_power !== undefined) return kw(connector.max_electric_power);
  const { max_voltage: volts, max_amperage: amps } = connector;
  if (volts === undefined || amps === undefined || volts <= 0 || amps <= 0) return undefined;
  const phases = connector.power_type?.toUpperCase() === "AC_3_PHASE" ? 3 : 1;
  return kw(volts * amps * phases);
}

function displayTexts(value: unknown): OcpiDisplayText[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: OcpiDisplayText[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const body = text(entry.text);
    if (body !== undefined) list.push({ language: text(entry.language) ?? "", text: body });
  }
  return list.length > 0 ? list : undefined;
}

/** A whole number of pixels or the like; anything else is unset. */
function count(value: unknown): number | undefined {
  const n = num(value);
  return n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined;
}

function boolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** An `Image`; one without a URL is none. */
function image(value: unknown): OcpiImage | undefined {
  if (!isRecord(value)) return undefined;
  const url = text(value.url);
  if (url === undefined) return undefined;
  return drop({
    url,
    thumbnail: text(value.thumbnail),
    category: text(value.category)?.toUpperCase(),
    type: text(value.type)?.toLowerCase(),
    width: count(value.width),
    height: count(value.height),
  });
}

const images = optionalList(image);

function businessDetails(value: unknown): OcpiBusinessDetails | undefined {
  if (!isRecord(value)) return undefined;
  const name = text(value.name);
  if (name === undefined) return undefined;
  return drop({ name, website: text(value.website), logo: image(value.logo) });
}

function relatedLocations(value: unknown): OcpiAdditionalGeoLocation[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: OcpiAdditionalGeoLocation[] = [];
  for (const entry of value) {
    const point = coordinates(entry);
    if (point === undefined || !isRecord(entry)) continue;
    const [name] = displayTexts([entry.name]) ?? [];
    list.push(name === undefined ? point : { ...point, name });
  }
  return list.length > 0 ? list : undefined;
}

function statusSchedule(value: unknown): OcpiStatusSchedule[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: OcpiStatusSchedule[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const begin = text(entry.period_begin);
    const status = text(entry.status)?.toUpperCase();
    if (begin === undefined || status === undefined) continue;
    list.push(drop({ period_begin: begin, period_end: text(entry.period_end), status }));
  }
  return list.length > 0 ? list : undefined;
}

function evseParking(value: unknown): OcpiEvseParking[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: OcpiEvseParking[] = [];
  for (const entry of value) {
    const id = isRecord(entry) ? text(entry.parking_id) : undefined;
    if (id === undefined || !isRecord(entry)) continue;
    list.push(drop({ parking_id: id, evse_position: text(entry.evse_position)?.toUpperCase() }));
  }
  return list.length > 0 ? list : undefined;
}

/** A 2.3.0 `Parking`; one without an id is none, since an EVSE names it by its id. */
function parkingPlace(value: unknown): OcpiParking | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  if (id === undefined) return undefined;
  const amount = (v: unknown) => {
    const n = num(v);
    return n !== undefined && n > 0 ? n : undefined;
  };
  return drop({
    id,
    physical_reference: text(value.physical_reference),
    vehicle_types: textList(value.vehicle_types)?.map((t) => t.toUpperCase()),
    max_vehicle_weight: amount(value.max_vehicle_weight),
    max_vehicle_height: amount(value.max_vehicle_height),
    max_vehicle_length: amount(value.max_vehicle_length),
    max_vehicle_width: amount(value.max_vehicle_width),
    parking_space_length: amount(value.parking_space_length),
    parking_space_width: amount(value.parking_space_width),
    dangerous_goods_allowed: boolean(value.dangerous_goods_allowed),
    direction: text(value.direction)?.toUpperCase(),
    drive_through: boolean(value.drive_through),
    restricted_to_type: boolean(value.restricted_to_type),
    reservation_required: boolean(value.reservation_required),
    time_limit: amount(value.time_limit),
    roofed: boolean(value.roofed),
    images: images(value.images),
    lighting: boolean(value.lighting),
    refrigeration_outlet: boolean(value.refrigeration_outlet),
    standards: textList(value.standards),
    apds_reference: text(value.apds_reference),
  });
}

const parkingPlaces = optionalList(parkingPlace);

function coordinates(value: unknown): { latitude: number; longitude: number } | undefined {
  if (!isRecord(value)) return undefined;
  const latitude = num(value.latitude);
  const longitude = num(value.longitude);
  if (latitude === undefined || longitude === undefined) return undefined;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return undefined;
  return { latitude, longitude };
}

function clock(value: unknown): string | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(raw);
  return match ? `${match[1]?.padStart(2, "0")}:${match[2]}` : raw;
}

function weekday(value: unknown): number | undefined {
  const number = num(value);
  if (number !== undefined && Number.isInteger(number) && number >= 1 && number <= 7) return number;
  const name = text(value)?.toUpperCase();
  const index = name === undefined ? -1 : WEEKDAYS.indexOf(name);
  return index < 0 ? undefined : index + 1;
}

function periods(value: unknown): OcpiExceptionalPeriod[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: OcpiExceptionalPeriod[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const begin = text(entry.period_begin);
    const end = text(entry.period_end);
    if (begin !== undefined && end !== undefined)
      list.push({ period_begin: begin, period_end: end });
  }
  return list.length > 0 ? list : undefined;
}

function openingTimes(value: unknown): OcpiOpeningTimes | undefined {
  if (!isRecord(value)) return undefined;
  const regular: OcpiRegularHours[] = [];
  if (Array.isArray(value.regular_hours)) {
    for (const entry of value.regular_hours) {
      if (!isRecord(entry)) continue;
      const day = weekday(entry.weekday);
      const begin = clock(entry.period_begin);
      const end = clock(entry.period_end);
      if (day !== undefined && begin !== undefined && end !== undefined) {
        regular.push({ weekday: day, period_begin: begin, period_end: end });
      }
    }
  }
  const always = value.twentyfourseven ?? value.twenty_four_seven;
  if (typeof always !== "boolean" && regular.length === 0) return undefined;
  return drop({
    twentyfourseven: typeof always === "boolean" ? always : false,
    regular_hours: regular.length > 0 ? regular : undefined,
    exceptional_openings: periods(value.exceptional_openings),
    exceptional_closings: periods(value.exceptional_closings),
  });
}

function normaliseConnector(raw: unknown): OcpiConnector {
  if (!isRecord(raw)) throw new OcpiDecodeError("a connector is not an object");
  const id = text(raw.id);
  if (id === undefined) throw new OcpiDecodeError("a connector has no id");
  return drop({
    id,
    standard: text(raw.standard),
    format: text(raw.format),
    power_type: text(raw.power_type),
    max_voltage: num(raw.max_voltage ?? raw.voltage),
    max_amperage: num(raw.max_amperage ?? raw.amperage),
    max_electric_power: parseWatts(raw.max_electric_power),
    capabilities: textList(raw.capabilities)?.map((c) => c.toUpperCase()),
    tariff_ids: textList(raw.tariff_ids),
    terms_and_conditions: text(raw.terms_and_conditions),
    last_updated: text(raw.last_updated),
    original_id: text(raw.original_id),
  });
}

function normaliseEvse(raw: unknown): OcpiEvse {
  if (!isRecord(raw)) throw new OcpiDecodeError("an EVSE is not an object");
  const uid = text(raw.uid) ?? text(raw.evse_id);
  if (uid === undefined) throw new OcpiDecodeError("an EVSE has neither uid nor evse_id");
  const connectors = Array.isArray(raw.connectors) ? raw.connectors.map(normaliseConnector) : [];
  const status = text(raw.status)?.toUpperCase();
  return drop({
    uid,
    evse_id: text(raw.evse_id),
    status,
    status_schedule: statusSchedule(raw.status_schedule),
    capabilities: textList(raw.capabilities),
    connectors,
    floor_level: text(raw.floor_level),
    coordinates: coordinates(raw.coordinates),
    physical_reference: text(raw.physical_reference),
    directions: displayTexts(raw.directions),
    parking_restrictions: textList(raw.parking_restrictions),
    parking: evseParking(raw.parking),
    accepted_service_providers: textList(raw.accepted_service_providers),
    images: images(raw.images),
    last_updated: text(raw.last_updated),
    status_last_updated: text(raw.status_last_updated),
    original_uid: text(raw.original_uid),
  });
}

/** Reads one OCPI location, with the OCPDB extras and 2.3.0 fields, as the wire type. */
export function normaliseLocation(raw: unknown): OcpiLocation {
  if (!isRecord(raw)) throw new OcpiDecodeError("a location is not an object");
  const id = text(raw.id);
  if (id === undefined) throw new OcpiDecodeError("a location has no id");
  const position = coordinates(raw.coordinates);
  if (position === undefined) {
    throw new OcpiDecodeError(`location ${id} has no usable coordinates`, "no_geometry");
  }
  // Read without them, it would have no charge point left.
  if (raw.evses != null && !Array.isArray(raw.evses))
    throw new OcpiDecodeError(`the evses of location ${id} are no list`);
  return drop({
    country_code: text(raw.country_code)?.toUpperCase(),
    party_id: text(raw.party_id)?.toUpperCase(),
    id,
    publish: typeof raw.publish === "boolean" ? raw.publish : undefined,
    name: text(raw.name),
    address: text(raw.address),
    city: text(raw.city),
    postal_code: text(raw.postal_code),
    state: text(raw.state),
    country: text(raw.country)?.toUpperCase(),
    coordinates: position,
    related_locations: relatedLocations(raw.related_locations),
    parking_type: text(raw.parking_type),
    evses: Array.isArray(raw.evses) ? raw.evses.map(normaliseEvse) : [],
    parking_places: parkingPlaces(raw.parking_places),
    directions: displayTexts(raw.directions),
    operator: businessDetails(raw.operator),
    suboperator: businessDetails(raw.suboperator),
    owner: businessDetails(raw.owner),
    facilities: textList(raw.facilities),
    time_zone: text(raw.time_zone),
    opening_times: openingTimes(raw.opening_times),
    charging_when_closed:
      typeof raw.charging_when_closed === "boolean" ? raw.charging_when_closed : undefined,
    images: images(raw.images),
    energy_mix: energyMix(raw.energy_mix),
    help_phone: text(raw.help_phone),
    last_updated: text(raw.last_updated),
    source: text(raw.source),
    original_id: text(raw.original_id),
  });
}

/**
 * A 2.2.1 `Price` (`excl_vat`, `incl_vat`) or a 2.3.0 `PriceLimit`
 * (`before_taxes`, `after_taxes`), which 2.3.0's `min_price` and
 * `max_price` are; a bare number is the amount before tax.
 */
function price(value: unknown): OcpiPrice | undefined {
  if (isRecord(value)) {
    const exclVat = num(value.excl_vat ?? value.before_taxes);
    if (exclVat === undefined) return undefined;
    return drop({ excl_vat: exclVat, incl_vat: num(value.incl_vat ?? value.after_taxes) });
  }
  const amount = num(value);
  return amount === undefined ? undefined : { excl_vat: amount };
}

function vat(component: RawRecord): number | undefined {
  const inline = num(component.vat);
  if (inline !== undefined) return inline;
  if (!Array.isArray(component.taxes)) return undefined;
  // Another tax (a city levy) is no VAT, and a tax that names nothing may be either.
  const named = component.taxes
    .filter(isRecord)
    .find((tax) => text(tax.name)?.toUpperCase() === "VAT");
  return num(named?.percentage);
}

function priceComponent(raw: unknown): OcpiPriceComponent {
  if (!isRecord(raw)) throw new OcpiDecodeError("a price component is not an object");
  const type = text(raw.type)?.toUpperCase();
  const amount = num(raw.price);
  if (type === undefined || amount === undefined) {
    throw new OcpiDecodeError("a price component has no type or price");
  }
  return drop({ type, price: amount, vat: vat(raw), step_size: num(raw.step_size) });
}

const RESTRICTIONS: ReadonlySet<string> = new Set([
  "start_time",
  "end_time",
  "start_date",
  "end_date",
  "min_kwh",
  "max_kwh",
  "min_current",
  "max_current",
  "min_power",
  "max_power",
  "min_duration",
  "max_duration",
  "min_vehicle_soc",
  "max_vehicle_soc",
  "min_congestion_threshold",
  "max_congestion_threshold",
  "day_of_week",
  "reservation",
  "booking",
]);

/**
 * An element's restrictions. One set to a value the decoder cannot read, or
 * one the decoder does not know, is named in `unreadable` rather than left out:
 * left out, it would apply the element beyond what was published. Nulls are
 * unset. Values are kept as written for the mapping to judge, except that a
 * kWh or duration bound of 0 is unset (NDW and OCPDB write 0 for an unset
 * `max_duration`).
 */
function restrictions(raw: unknown): OcpiRestrictions | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) return { unreadable: ["restrictions"] };
  const unreadable: string[] = [];
  const read = <T>(key: string, value: T | undefined): T | undefined => {
    if (value === undefined && raw[key] !== undefined && raw[key] !== null) unreadable.push(key);
    return value;
  };
  const amount = (key: string) => read(key, num(raw[key]));
  const nonZero = (key: string) => {
    const value = amount(key);
    return value === 0 ? undefined : value;
  };
  const result = drop<OcpiRestrictions>({
    start_time: read("start_time", clock(raw.start_time)),
    end_time: read("end_time", clock(raw.end_time)),
    start_date: read("start_date", text(raw.start_date)),
    end_date: read("end_date", text(raw.end_date)),
    min_kwh: nonZero("min_kwh"),
    max_kwh: nonZero("max_kwh"),
    min_current: amount("min_current"),
    max_current: amount("max_current"),
    min_power: amount("min_power"),
    max_power: amount("max_power"),
    min_duration: nonZero("min_duration"),
    max_duration: nonZero("max_duration"),
    min_vehicle_soc: amount("min_vehicle_soc"),
    max_vehicle_soc: amount("max_vehicle_soc"),
    min_congestion_threshold: amount("min_congestion_threshold"),
    max_congestion_threshold: amount("max_congestion_threshold"),
    day_of_week: textList(raw.day_of_week)?.map((d) => d.toUpperCase()),
    reservation: read("reservation", text(raw.reservation)),
    booking: read("booking", text(raw.booking)?.toUpperCase()),
  });
  const days = raw.day_of_week;
  if (
    days !== undefined &&
    days !== null &&
    (!Array.isArray(days) || (result.day_of_week ?? []).length !== days.length)
  ) {
    unreadable.push("day_of_week");
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!RESTRICTIONS.has(key) && value !== undefined && value !== null) unreadable.push(key);
  }
  if (unreadable.length > 0) result.unreadable = unreadable;
  return Object.keys(result).length > 0 ? result : undefined;
}

function element(raw: unknown): OcpiTariffElement {
  if (!isRecord(raw)) throw new OcpiDecodeError("a tariff element is not an object");
  const components = Array.isArray(raw.price_components) ? raw.price_components : [];
  return drop({
    price_components: components.map(priceComponent),
    restrictions: restrictions(raw.restrictions),
  });
}

function energyMix(value: unknown): OcpiEnergyMix | undefined {
  if (!isRecord(value)) return undefined;
  const sources = (Array.isArray(value.energy_sources) ? value.energy_sources : [])
    .filter(isRecord)
    .flatMap((entry) => {
      const source = text(entry.source)?.toUpperCase();
      const percentage = num(entry.percentage);
      return source === undefined || percentage === undefined ? [] : [{ source, percentage }];
    });
  const impacts = (Array.isArray(value.environ_impact) ? value.environ_impact : [])
    .filter(isRecord)
    .flatMap((entry) => {
      const category = text(entry.category)?.toUpperCase();
      const amount = num(entry.amount);
      return category === undefined || amount === undefined ? [] : [{ category, amount }];
    });
  const mix = drop<OcpiEnergyMix>({
    is_green_energy: typeof value.is_green_energy === "boolean" ? value.is_green_energy : undefined,
    energy_sources: sources.length > 0 ? sources : undefined,
    environ_impact: impacts.length > 0 ? impacts : undefined,
    supplier_name: text(value.supplier_name),
    energy_product_name: text(value.energy_product_name),
  });
  return Object.keys(mix).length > 0 ? mix : undefined;
}

/**
 * Reads one OCPI tariff, with the OCPDB `taxes[]` and the 2.3.0
 * `tax_included`, as the wire type. `tax_included` is kept as written
 * (upper-cased), a value OCPI does not define included, for the mapping to judge.
 */
export function normaliseTariff(raw: unknown): OcpiTariff {
  if (!isRecord(raw)) throw new OcpiDecodeError("a tariff is not an object");
  const id = text(raw.id);
  if (id === undefined) throw new OcpiDecodeError("a tariff has no id");
  const currency = text(raw.currency)?.toUpperCase();
  if (currency === undefined) throw new OcpiDecodeError(`tariff ${id} has no currency`);
  // An ISO 4217 code: a price in any other unit cannot be stated or compared.
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new OcpiDecodeError(`tariff ${id} has no ISO 4217 currency`);
  }
  return drop({
    country_code: text(raw.country_code)?.toUpperCase(),
    party_id: text(raw.party_id)?.toUpperCase(),
    id,
    currency,
    type: text(raw.type)?.toUpperCase(),
    name: text(raw.name),
    tariff_alt_text: displayTexts(raw.tariff_alt_text),
    tariff_alt_url: text(raw.tariff_alt_url),
    min_price: price(raw.min_price),
    max_price: price(raw.max_price),
    preauthorize_amount: num(raw.preauthorize_amount),
    elements: Array.isArray(raw.elements) ? raw.elements.map(element) : [],
    start_date_time: text(raw.start_date_time),
    end_date_time: text(raw.end_date_time),
    energy_mix: energyMix(raw.energy_mix),
    tax_included: text(raw.tax_included)?.toUpperCase(),
    last_updated: text(raw.last_updated),
    source: text(raw.source),
    original_id: text(raw.original_id),
  });
}
