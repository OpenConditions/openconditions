import {
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  type StatusIndex,
  type StatusOutput,
} from "@openconditions/ingest-framework";
import {
  isRecord,
  normaliseLocation,
  normaliseTariff,
  OcpiDecodeError,
  text,
} from "@openconditions/ocpi";
import type { ChargingCatalogFeed } from "../feed-schema.js";
import { type EvseState, mapOcpi, ocpiStatusReadings } from "./ocpi.js";

/**
 * The records of a DXP answer, `{"cpo": [{idro_id, <list>: [...]}]}`, every
 * operator's together. An answer without an operator or a record, or with an
 * operator whose list is missing, is refused whole: read as the country's
 * complete set, it would withdraw what it lacks.
 */
function recordsOf(body: Buffer, list: "locations" | "tariffs"): unknown[] {
  let doc: unknown;
  try {
    doc = JSON.parse(body.toString("utf8"));
  } catch (error) {
    throw new OcpiDecodeError(`not JSON: ${(error as Error).message}`);
  }
  const cpos = isRecord(doc) ? doc["cpo"] : undefined;
  if (!Array.isArray(cpos)) throw new OcpiDecodeError("the payload carries no cpo list");
  const records = cpos.flatMap((cpo: unknown, index) => {
    const own = isRecord(cpo) ? cpo[list] : undefined;
    if (!Array.isArray(own)) throw new OcpiDecodeError(`cpo ${index} carries no ${list} list`);
    return own as unknown[];
  });
  if (records.length === 0) throw new OcpiDecodeError(`the payload lists no ${list}`);
  return records;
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

/**
 * Transport Infrastructure Ireland's Data Exchange Platform: OCPI 2.2.1 in an
 * envelope of its own, the locations in `main`, the EVSE states in `status`
 * and the tariffs in `tariffs`; then the OCPI mapping.
 */
export function parseTiiDxp(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const main = payloads["main"] ?? [];
  if (main.length === 0) return emptyParseOutput();
  const records = (role: string, list: "locations" | "tariffs") =>
    (payloads[role] ?? []).flatMap((body) => recordsOf(body, list));
  return mapOcpi(
    feed,
    {
      locations: readAll(feed.id, records("main", "locations"), normaliseLocation),
      rejected: 0,
      statuses: statesOf(feed.id, payloads["status"] ?? []),
      statusKey: (loc, evse) => partyUid(loc.country_code, loc.party_id, evse.uid),
      tariffs: readAll(feed.id, records("tariffs", "tariffs"), normaliseTariff),
    },
    ctx,
  );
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
