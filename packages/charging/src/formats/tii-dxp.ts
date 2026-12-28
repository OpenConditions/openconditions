import {
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  type StatusIndex,
  type StatusOutput,
} from "@openconditions/ingest-framework";
import { sourceRecordId } from "@openconditions/model";
import {
  isRecord,
  normaliseLocation,
  normaliseTariff,
  OcpiDecodeError,
  type OcpiLocation,
  text,
} from "@openconditions/ocpi";
import type { ChargingCatalogFeed } from "../feed-schema.js";
import { type EvseState, heldTariff, mapOcpi, ocpiStatusReadings, partyPrefix } from "./ocpi.js";

/**
 * How long the sites and offers of an operator stay once the answer lists
 * none of its locations: an outage between the operator and TII is not told
 * apart from its leaving, and the locations are read once a day.
 */
const ABSENT_OPERATOR_GRACE_SEC = 7 * 86_400;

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

/** The readable locations of the `main` role; an operator without a list is malformed. */
function locationsOf(feedId: string, payloads: FeedPayloads): OcpiLocation[] {
  const operators = (payloads["main"] ?? []).flatMap((body) => operatorsOf(body, "locations"));
  recordSkipped(feedId, "malformed", operators.filter((records) => records === undefined).length);
  return readAll(
    feedId,
    operators.flatMap((records) => records ?? []),
    normaliseLocation,
  );
}

/**
 * The ids the answer speaks for: those of the operators with a location in it.
 * One that is missing, or whose list is missing, empty or unreadable to its
 * last record, is an operator the answer may have lost.
 */
function statedPrefixes(feed: ChargingCatalogFeed, locations: readonly OcpiLocation[]): string[] {
  const parties = new Set(
    locations.map(partyPrefix).filter((prefix): prefix is string => prefix !== undefined),
  );
  return [...parties].flatMap((party) => [
    sourceRecordId("feature", feed.id, party),
    sourceRecordId("offer", feed.id, party),
  ]);
}

/**
 * Transport Infrastructure Ireland's Data Exchange Platform: OCPI 2.2.1 in an
 * envelope of its own, the locations in `main`, the EVSE states in `status`
 * and the tariffs in `tariffs`; then the OCPI mapping. The parse speaks only
 * for the operators whose locations it holds.
 */
export function parseTiiDxp(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  if ((payloads["main"] ?? []).length === 0) return emptyParseOutput();
  const locations = locationsOf(feed.id, payloads);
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
    },
    ctx,
  );
  // The states are complete all the same: a site the answer lacks has none it can be read by.
  out.publication = {
    featuresComplete: true,
    offersComplete: true,
    statesComplete: true,
    stated: {
      idPrefixes: statedPrefixes(feed, locations),
      graceSec: ABSENT_OPERATOR_GRACE_SEC,
    },
  };
  return out;
}

/** The status-only reading of the DXP's `status` role. */
export function parseTiiDxpStatus(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  return ocpiStatusReadings(feed, statesOf(feed.id, payloads["status"] ?? []), index, ctx);
}
