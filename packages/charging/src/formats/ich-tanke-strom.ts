import {
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  type StatusIndex,
  type StatusOutput,
} from "@openconditions/ingest-framework";
import { type OcpiLocation, type RawRecord, text } from "@openconditions/ocpi";
import type { ChargingCatalogFeed } from "../feed-schema.js";
import {
  liveStatesOf,
  locationsOf,
  mapOcpi,
  ocpiStatusReadings,
  tariffsLeftOut,
  tariffsOf,
} from "./ocpi.js";

/** An EVSE's uid with its location: some parties give one uid at two locations. */
const locationUid = (country = "", party = "", location = "", uid = "") =>
  JSON.stringify([country, party, location, uid]);

/** The EVSE a record of the status role names; undefined when it does not say where. */
function statusKey(raw: RawRecord): string | undefined {
  const country = text(raw["country_code"])?.toUpperCase();
  const party = text(raw["party_id"])?.toUpperCase();
  const location = text(raw["location_id"]);
  const uid = text(raw["evse_uid"]);
  return country && party && location && uid
    ? locationUid(country, party, location, uid)
    : undefined;
}

/**
 * The locations with the EVSEs still there. One its location calls `REMOVED`
 * is gone, though the status role can still hold its last status; a location
 * left with none, or that lists none, is no charging site. BFE's own map
 * shows neither.
 */
function* standing(locations: Iterable<OcpiLocation>): Generator<OcpiLocation, void> {
  for (const location of locations) {
    const evses = location.evses.filter((e) => e.status?.toUpperCase() !== "REMOVED");
    if (evses.length > 0) yield { ...location, evses };
  }
}

/** The index without the locations' own states, for polls that read the status role alone. */
const withoutListedStates = (index: StatusIndex): StatusIndex =>
  new Map(
    [...index].map(([key, subjects]) => [
      key,
      subjects.map(({ snapshotStatus: _status, snapshotAt: _at, ...subject }) => subject),
    ]),
  );

/**
 * The OCPI 2.3.0 of ich-tanke-strom.ch, every operator's records in one list
 * per role: the locations in `main`, the EVSE states in `status` and those
 * received since in `changes`, named by their location, and the tariffs in
 * `tariffs`, which a connector names among its own party's only; then the OCPI
 * mapping. The state an EVSE has in the location list is a copy from when BFE
 * last compiled it: it is read, as of its own time, where the status role has
 * none, and by the full parse alone. A poll of the changes cannot tell an EVSE
 * without a status from one that did not change.
 */
export function parseIchTankeStrom(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const main = payloads["main"] ?? [];
  if (main.length === 0) return emptyParseOutput();
  const out = mapOcpi(
    feed,
    {
      locations: standing(locationsOf(feed.id, main)),
      rejected: 0,
      statuses: liveStatesOf(feed.id, payloads, statusKey),
      statusKey: (loc, evse) => locationUid(loc.country_code, loc.party_id, loc.id, evse.uid),
      tariffs: tariffsOf(feed.id, payloads["tariffs"] ?? []),
      ownTariffsOnly: true,
      tariffsLeftOut: tariffsLeftOut(feed, payloads),
    },
    ctx,
  );
  if (out.statusIndex !== undefined) out.statusIndex = withoutListedStates(out.statusIndex);
  return out;
}

/** The status-only reading of the `status` and `changes` roles. */
export function parseIchTankeStromStatus(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  return ocpiStatusReadings(feed, liveStatesOf(feed.id, payloads, statusKey), index, ctx);
}
