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
  type OcpiLocation,
  text,
} from "@openconditions/ocpi";
import type { ChargingCatalogFeed } from "../feed-schema.js";
import { type EvseState, heldTariff, mapOcpi, ocpiStatusReadings } from "./ocpi.js";

/** One operator's share of a DXP answer; without `records`, its list is missing. */
interface OperatorShare {
  idroId?: string;
  records?: unknown[];
}

/**
 * The operators of a DXP answer, `{"cpo": [{idro_id, <list>: [...]}]}`. An
 * answer without an operator or a record is refused whole: read as the
 * country's complete set, it would withdraw what it lacks.
 */
function operatorsOf(body: Buffer, list: "locations" | "tariffs"): OperatorShare[] {
  let doc: unknown;
  try {
    doc = JSON.parse(body.toString("utf8"));
  } catch (error) {
    throw new OcpiDecodeError(`not JSON: ${(error as Error).message}`);
  }
  const cpos = isRecord(doc) ? doc["cpo"] : undefined;
  if (!Array.isArray(cpos)) throw new OcpiDecodeError("the payload carries no cpo list");
  const shares = cpos.map((cpo: unknown): OperatorShare => {
    if (!isRecord(cpo)) return {};
    const idroId = text(cpo["idro_id"]);
    const records = cpo[list];
    return {
      ...(idroId === undefined ? {} : { idroId }),
      ...(Array.isArray(records) ? { records: records as unknown[] } : {}),
    };
  });
  if (!shares.some((s) => s.records !== undefined && s.records.length > 0)) {
    throw new OcpiDecodeError(`the payload lists no ${list}`);
  }
  return shares;
}

/** Every operator's records together; an operator whose list is missing refuses the answer. */
function recordsOf(body: Buffer, list: "locations" | "tariffs"): unknown[] {
  return operatorsOf(body, list).flatMap(({ records }, index) => {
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

/**
 * The locations of the `main` role, and whether they are every operator's. An
 * operator whose list is missing, empty or unreadable to its last record, or
 * that the `status` role alone lists, is an operator the answer lost, not one
 * that took its sites away.
 */
function locationsOf(
  feedId: string,
  payloads: FeedPayloads,
): { locations: OcpiLocation[]; complete: boolean } {
  const locations: OcpiLocation[] = [];
  const listed = new Set<string>();
  let complete = true;
  for (const { idroId, records } of (payloads["main"] ?? []).flatMap((body) =>
    operatorsOf(body, "locations"),
  )) {
    if (idroId !== undefined) listed.add(idroId);
    if (records === undefined) recordSkipped(feedId, "malformed");
    const own = readAll(feedId, records ?? [], normaliseLocation);
    if (own.length === 0) complete = false;
    for (const location of own) locations.push(location);
  }
  for (const { idroId, records = [] } of (payloads["status"] ?? []).flatMap((body) =>
    operatorsOf(body, "locations"),
  )) {
    if (idroId !== undefined && records.length > 0 && !listed.has(idroId)) complete = false;
  }
  return { locations, complete };
}

/**
 * Transport Infrastructure Ireland's Data Exchange Platform: OCPI 2.2.1 in an
 * envelope of its own, the locations in `main`, the EVSE states in `status`
 * and the tariffs in `tariffs`; then the OCPI mapping. Where an operator's
 * locations are not all there, the parse withdraws no site and no offer: the
 * sites it does hold are updated, the others stand.
 */
export function parseTiiDxp(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  if ((payloads["main"] ?? []).length === 0) return emptyParseOutput();
  const { locations, complete } = locationsOf(feed.id, payloads);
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
  // The states stay complete: a site the answer lost has none it can be read by.
  if (!complete) {
    out.publication = { featuresComplete: false, offersComplete: false, statesComplete: true };
  }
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
