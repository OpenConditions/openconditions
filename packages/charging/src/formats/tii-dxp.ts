import {
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  type StatusIndex,
  type StatusOutput,
} from "@openconditions/ingest-framework/importer";
import { sourceRecordId } from "@openconditions/model";
import {
  isRecord,
  normaliseLocation,
  normaliseTariff,
  OcpiDecodeError,
  type OcpiLocation,
  text,
} from "@openconditions/ocpi";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { siteId } from "../records.js";
import {
  type EvseState,
  heldTariff,
  mapOcpi,
  ocpiStatusReadings,
  partyPrefix,
  stationIdOf,
  tariffsLeftOut,
} from "./ocpi.js";

/**
 * How long the sites and offers of an operator stay once the answer lists
 * none of its locations, or of a location once it cannot be read: an outage between the operator and TII is not told
 * apart from its leaving, and the locations are read once a day.
 */
const ABSENT_GRACE_SEC = 7 * 86_400;

/**
 * Each operator's records of a DXP answer, `{"cpo": [{idro_id, <list>:
 * [...]}]}`; undefined for an operator whose list is missing. An answer
 * without an operator or a record is refused whole.
 */
function operatorsOf(body: Buffer, list: "locations" | "tariffs"): (unknown[] | undefined)[] {
  let doc: unknown;
  try {
    doc = JSON.parse(body.toString("utf8"));
  } catch (error) {
    throw new OcpiDecodeError(`not JSON: ${(error as Error).message}`);
  }
  const cpos = isRecord(doc) ? doc["cpo"] : undefined;
  if (!Array.isArray(cpos)) throw new OcpiDecodeError("the payload carries no cpo list");
  const operators = cpos.map((cpo: unknown) => {
    const records = isRecord(cpo) ? cpo[list] : undefined;
    return Array.isArray(records) ? (records as unknown[]) : undefined;
  });
  if (!operators.some((records) => records !== undefined && records.length > 0)) {
    throw new OcpiDecodeError(`the payload lists no ${list}`);
  }
  return operators;
}

/** Every operator's records together; an operator whose list is missing refuses the answer. */
function recordsOf(body: Buffer, list: "locations" | "tariffs"): unknown[] {
  return operatorsOf(body, list).flatMap((records, index) => {
    if (records === undefined) throw new OcpiDecodeError(`cpo ${index} carries no ${list} list`);
    return records;
  });
}

/** Reads each record, skipping those the decoder refuses under its reason. */
function readAll<T>(feedId: string, records: unknown[], read: (raw: unknown) => T): T[] {
  return records.flatMap((raw) => {
    try {
      return [read(raw)];
    } catch (error) {
      if (!(error instanceof OcpiDecodeError)) throw error;
      recordSkipped(feedId, error.reason);
      return [];
    }
  });
}

/**
 * An EVSE's uid with its location's party: OCPI makes a uid unique within one
 * operator's platform only, and one answer holds every operator's.
 */
const partyUid = (countryCode = "", partyId = "", uid: string) =>
  JSON.stringify([countryCode, partyId, uid]);

/**
 * The live states of the `status` role, whose locations hold only their
 * EVSEs' ids, status and `last_updated`, by party and uid. An EVSE without a
 * uid or status, and a location without a list of them, is malformed.
 */
function statesOf(feedId: string, bodies: readonly Buffer[]): Map<string, EvseState> {
  const states = new Map<string, EvseState>();
  for (const location of bodies.flatMap((body) => recordsOf(body, "locations"))) {
    if (!isRecord(location) || !Array.isArray(location["evses"])) {
      recordSkipped(feedId, "malformed");
      continue;
    }
    const country = text(location["country_code"])?.toUpperCase();
    const party = text(location["party_id"])?.toUpperCase();
    for (const evse of location["evses"] as unknown[]) {
      const uid = isRecord(evse) ? (text(evse["uid"]) ?? text(evse["evse_id"])) : undefined;
      const status = isRecord(evse) ? text(evse["status"])?.toUpperCase() : undefined;
      if (!isRecord(evse) || uid === undefined || status === undefined) {
        recordSkipped(feedId, "malformed");
        continue;
      }
      const at = text(evse["last_updated"]);
      states.set(partyUid(country, party, uid), at === undefined ? { status } : { status, at });
    }
  }
  return states;
}

/** What the `main` role lists: the locations read, and what it speaks for. */
interface Listed {
  locations: OcpiLocation[];
  /** The id prefixes of the operators whose locations are all accounted for. */
  idPrefixes: string[];
  /** The sites of the locations that could not be read, by their ids. */
  unread: string[];
}

/**
 * The locations of the `main` role. The answer speaks for an operator with a
 * readable location in it, but not for the site of a location it lists and
 * that cannot be read; where such a location does not even say which one it
 * is, any of its operator's may be meant, and the answer does not speak for
 * the operator. One that is missing, or whose list is missing, empty or
 * unreadable to its last record, is an operator the answer may have lost.
 */
function locationsOf(feed: ChargingReaderFeed, payloads: FeedPayloads): Listed {
  const locations: OcpiLocation[] = [];
  const parties = new Set<string>();
  const doubtful = new Set<string>();
  const unread: string[] = [];
  for (const records of (payloads["main"] ?? []).flatMap((b) => operatorsOf(b, "locations"))) {
    if (records === undefined) {
      recordSkipped(feed.id, "malformed");
      continue;
    }
    const own = new Set<string>();
    let unnamed = false;
    for (const raw of records) {
      const [location] = readAll(feed.id, [raw], normaliseLocation);
      if (location !== undefined) {
        const party = partyPrefix(location);
        // The DXP combines many operators. An unqualified id cannot identify a site.
        if (party === undefined) {
          recordSkipped(feed.id, "malformed");
          unnamed = true;
          continue;
        }
        locations.push(location);
        own.add(party);
        continue;
      }
      const stationId = unreadStationId(raw);
      if (stationId === undefined) unnamed = true;
      else unread.push(siteId(feed, stationId));
    }
    for (const party of own) (unnamed ? doubtful : parties).add(party);
  }
  const idPrefixes = [...parties]
    .filter((party) => !doubtful.has(party))
    .flatMap((party) => [
      sourceRecordId("feature", feed.id, party),
      sourceRecordId("offer", feed.id, party),
    ]);
  return { locations, idPrefixes, unread };
}

/** The station id of a location that cannot be read, when it still names its party and id. */
function unreadStationId(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  const id = text(raw["id"]);
  const country_code = text(raw["country_code"])?.toUpperCase();
  const party_id = text(raw["party_id"])?.toUpperCase();
  if (id === undefined || country_code === undefined || party_id === undefined) return undefined;
  return stationIdOf({ id, country_code, party_id });
}

/**
 * Transport Infrastructure Ireland's Data Exchange Platform: OCPI 2.2.1 in an
 * envelope of its own, the locations in `main`, the EVSE states in `status`
 * and the tariffs in `tariffs`; then the OCPI mapping. The parse speaks only
 * for the operators and locations it can read.
 */
export function parseTiiDxp(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  if ((payloads["main"] ?? []).length === 0) return emptyParseOutput();
  const { locations, idPrefixes, unread } = locationsOf(feed, payloads);
  const tariffs = (payloads["tariffs"] ?? []).flatMap((body) => recordsOf(body, "tariffs"));
  const out = mapOcpi(
    feed,
    {
      locations,
      rejected: 0,
      statuses: statesOf(feed.id, payloads["status"] ?? []),
      statusKey: (loc, evse) => partyUid(loc.country_code, loc.party_id, evse.uid),
      tariffs: readAll(feed.id, tariffs, normaliseTariff).map(heldTariff),
      ownTariffsOnly: true,
      tariffsLeftOut: tariffsLeftOut(feed, payloads),
    },
    ctx,
  );
  // The states are complete all the same: a site the answer lacks has none it can be read by.
  out.publication = {
    featuresComplete: true,
    offersComplete: true,
    statesComplete: true,
    stated: { idPrefixes, unread, graceSec: ABSENT_GRACE_SEC },
  };
  return out;
}

/** The status-only reading of the DXP's `status` role. */
export function parseTiiDxpStatus(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  return ocpiStatusReadings(feed, statesOf(feed.id, payloads["status"] ?? []), index, ctx);
}
