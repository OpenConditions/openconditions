import { createHash } from "node:crypto";
import {
  accountFor,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  type StatusIndex,
  type StatusOutput,
} from "@openconditions/ingest-framework/importer";
import {
  isRecord,
  normaliseEmi3,
  normaliseLocation,
  normaliseTariff,
  OcpiDecodeError,
  type OcpiDisplayText,
  type OcpiEvse,
  type OcpiLocation,
  type OcpiTariff,
  ocpiListEntries,
  type RawRecord,
  text,
} from "@openconditions/ocpi";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { instantIn, statusIsLive } from "../site.js";
import { type EvseState, heldTariff, locationUid, mapOcpi, ocpiStatusReadings } from "./ocpi.js";

/** The UTF-8 byte order mark both files start with, which is no JSON. */
const BYTE_ORDER_MARK = Buffer.from("\uFEFF");

/**
 * The records of a file's `Locations`. The register always lists thousands,
 * so an empty list is refused rather than read as every charger being gone.
 */
function* recordsOf(bodies: readonly Buffer[]): Generator<unknown, void> {
  for (const body of bodies) {
    const marked = body.subarray(0, BYTE_ORDER_MARK.length).equals(BYTE_ORDER_MARK);
    const json = marked ? body.subarray(BYTE_ORDER_MARK.length) : body;
    let empty = true;
    for (const { value } of ocpiListEntries<unknown>(json, ["Locations"])) {
      empty = false;
      yield value;
    }
    if (empty) throw new OcpiDecodeError("the payload lists no locations");
    accountFor(body);
  }
}

/** What `read` makes of a record; one the decoder refuses is skipped under its reason. */
function readOne<T>(feedId: string, read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof OcpiDecodeError)) throw error;
    recordSkipped(feedId, error.reason);
    return undefined;
  }
}

/** Each EVSE of the status file with its key; one without a uid or status is malformed. */
function* liveEvses(
  feedId: string,
  bodies: readonly Buffer[],
): Generator<{ key: string; evse: RawRecord; state: EvseState }, void> {
  for (const location of recordsOf(bodies)) {
    if (!isRecord(location) || !Array.isArray(location["evses"])) {
      recordSkipped(feedId, "malformed");
      continue;
    }
    const country = text(location["country_code"])?.toUpperCase();
    const party = text(location["party_id"])?.toUpperCase();
    const id = text(location["id"]);
    for (const evse of location["evses"] as unknown[]) {
      const uid = isRecord(evse) ? text(evse["uid"]) : undefined;
      const status = isRecord(evse) ? text(evse["status"])?.toUpperCase() : undefined;
      if (!isRecord(evse) || uid === undefined || status === undefined) {
        recordSkipped(feedId, "malformed");
        continue;
      }
      const at = text(evse["last_updated"]);
      yield {
        key: locationUid(country, party, id, uid),
        evse,
        state: at === undefined ? { status } : { status, at },
      };
    }
  }
}

/**
 * The elements, marked unreadable where one prices again what an earlier one
 * without restrictions already does. The operators send restrictions, and the
 * register publishes the elements without them: free parking and then parking
 * at 1.80 an hour, with nothing to say from when. As OCPI reads that, the
 * second price would never apply.
 */
function conditionedElements(elements: OcpiTariff["elements"]): OcpiTariff["elements"] {
  const priced = new Set<string>();
  const repeats = elements.some((element) => {
    const types = element.price_components.map((c) => c.type);
    const repeated = types.some((type) => priced.has(type));
    if (element.restrictions === undefined) for (const type of types) priced.add(type);
    return repeated;
  });
  return repeats
    ? elements.map((e) => ({ ...e, restrictions: { unreadable: ["restrictions"] } }))
    : elements;
}

/**
 * A tariff as a connector holds it. The register leaves its id out, so it is
 * named by what it says, and a changed price is another tariff. OCPI prices
 * are before VAT, which the operators' own price lists confirm for those that
 * give a rate. Without one, the same prices look rounded with VAT included:
 * that tariff says nothing of VAT. `DEFAULT` is no OCPI type and says nothing
 * either.
 */
function inlineTariff(raw: unknown): OcpiTariff {
  if (!isRecord(raw)) throw new OcpiDecodeError("a tariff is not an object");
  const { id: _id, last_updated: _updated, type, ...read } = normaliseTariff({ ...raw, id: "-" });
  const rateless = read.elements.some((e) =>
    e.price_components.some((c) => c.price > 0 && c.vat === undefined),
  );
  const tariff = {
    ...read,
    ...(type === undefined || type === "DEFAULT" ? {} : { type }),
    ...(rateless && read.tax_included === undefined ? { tax_included: "N/A" } : {}),
  };
  const id = createHash("sha256").update(JSON.stringify(tariff)).digest("hex").slice(0, 16);
  return { ...tariff, id, elements: conditionedElements(tariff.elements) };
}

/** What the status file says of the EVSEs, by their keys. */
interface Live {
  states: Map<string, EvseState>;
  tariffs: Map<string, OcpiTariff>;
  /** The tariff ids of each connector, by its EVSE's key and its own id. */
  named: Map<string, Map<string, string[]>>;
}

function liveOf(feedId: string, bodies: readonly Buffer[]): Live {
  const live: Live = { states: new Map(), tariffs: new Map(), named: new Map() };
  for (const { key, evse, state } of liveEvses(feedId, bodies)) {
    live.states.set(key, state);
    const connectors = new Map<string, string[]>();
    for (const connector of Array.isArray(evse["connectors"]) ? evse["connectors"] : []) {
      const id = isRecord(connector) ? text(connector["id"]) : undefined;
      const inline: unknown = isRecord(connector) ? connector["_openapiTariffs"] : undefined;
      if (id === undefined || !Array.isArray(inline)) continue;
      const ids = inline.flatMap((raw: unknown) => {
        const tariff = readOne(feedId, () => inlineTariff(raw));
        if (tariff === undefined) return [];
        live.tariffs.set(tariff.id, tariff);
        return [tariff.id];
      });
      if (ids.length > 0) connectors.set(id, [...new Set(ids)]);
    }
    if (connectors.size > 0) live.named.set(key, connectors);
  }
  refuseWithout(live.states, "states");
  // Published without a price, the file would withdraw every stored one.
  refuseWithout(live.tariffs, "prices");
  return live;
}

/** Refuses a status file with none of what it always lists by the thousand. */
function refuseWithout(read: ReadonlyMap<string, unknown>, what: string): void {
  if (read.size === 0) throw new OcpiDecodeError(`the status file gives no ${what}`);
}

const keyOf = (loc: OcpiLocation, evse: OcpiEvse) =>
  locationUid(loc.country_code, loc.party_id, loc.id, evse.uid);

/** Directions with something to say: many are a lone dash. */
const said = (texts: OcpiDisplayText[] | undefined) => texts?.filter((t) => t.text !== "-");

/**
 * A location without what the register garbles: `state` holds a condition
 * ("Good state"), a placeholder or a region cut at 20 characters, and
 * `floor_level`, cut at four, mostly the start of a name ("Char"). An EVSE at
 * 0, 0 has no position of its own. The EVSEs
 * come without their state, a copy from when the file was made, and with the
 * tariffs the status file gives their connectors.
 */
function tidied(location: OcpiLocation, named: Live["named"]): OcpiLocation {
  const { state: _state, directions, evses, ...rest } = location;
  return {
    ...rest,
    directions: said(directions),
    evses: evses.map((evse) => {
      const { status: _status, floor_level: floor, directions: way, coordinates, ...point } = evse;
      const tariffs = named.get(keyOf(location, evse));
      return {
        ...point,
        ...(coordinates?.latitude === 0 && coordinates.longitude === 0 ? {} : { coordinates }),
        ...(floor !== undefined && /^-?\d+$/.test(floor) ? { floor_level: floor } : {}),
        directions: said(way),
        connectors: evse.connectors.map((c) => ({ ...c, tariff_ids: tariffs?.get(c.id) })),
      };
    }),
  };
}

/**
 * The published locations without the entries their operators left behind.
 * Some gave a charge point a new location, or the location a new id, and the
 * old one still stands with its last state. Of the entries of one party's
 * eMI3 id only those go whose state is too old to be read and older than
 * another's. Where both reported lately, the file does not tell a move from
 * two charge points under one id, and both stay.
 */
function withoutLeftBehind(
  locations: readonly OcpiLocation[],
  states: Live["states"],
  fetchedAt: string,
): OcpiLocation[] {
  const at = (loc: OcpiLocation, evse: OcpiEvse) =>
    instantIn("UTC", states.get(keyOf(loc, evse))?.at);
  const pointOf = (loc: OcpiLocation, evse: OcpiEvse) =>
    evse.evse_id === undefined
      ? undefined
      : JSON.stringify([loc.party_id, normaliseEmi3(evse.evse_id)]);
  const latest = new Map<string, number>();
  for (const loc of locations) {
    for (const evse of loc.evses) {
      const point = pointOf(loc, evse);
      const time = at(loc, evse);
      if (point === undefined || time === undefined) continue;
      latest.set(point, Math.max(Date.parse(time), latest.get(point) ?? 0));
    }
  }
  return locations.flatMap((loc) => {
    const evses = loc.evses.filter((evse) => {
      const point = pointOf(loc, evse);
      const time = at(loc, evse);
      if (point === undefined || time === undefined || statusIsLive(time, fetchedAt)) return true;
      return Date.parse(time) >= (latest.get(point) ?? 0);
    });
    return loc.evses.length > 0 && evses.length === 0 ? [] : [{ ...loc, evses }];
  });
}

/**
 * Greece's register of charging infrastructure (MYFAH), which publishes what
 * the operators send it by OCPI 2.2 as two files of its own: the locations in
 * `main`, and in `status` every EVSE's state with the tariffs written out on
 * its connectors; then the OCPI mapping. Some parties give one EVSE uid at
 * two locations, so the files are joined by location. Times are UTC and do
 * not say so.
 */
export function parseMyfah(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const main = payloads["main"] ?? [];
  if (main.length === 0) return emptyParseOutput();
  const live = liveOf(feed.id, payloads["status"] ?? []);
  const locations: OcpiLocation[] = [];
  for (const raw of recordsOf(main)) {
    const location = readOne(feed.id, () => normaliseLocation(raw));
    if (location === undefined || location.publish === false) continue;
    locations.push(tidied(location, live.named));
  }
  return mapOcpi(
    feed,
    {
      locations: withoutLeftBehind(locations, live.states, ctx.fetchedAt),
      rejected: 0,
      statuses: live.states,
      statusKey: keyOf,
      tariffs: [...live.tariffs.values()].map(heldTariff),
    },
    ctx,
  );
}

/** The status-only reading of the `status` role; its prices are the full parse's. */
export function parseMyfahStatus(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  const states = new Map<string, EvseState>();
  for (const { key, state } of liveEvses(feed.id, payloads["status"] ?? [])) states.set(key, state);
  refuseWithout(states, "states");
  return ocpiStatusReadings(feed, states, index, ctx);
}
