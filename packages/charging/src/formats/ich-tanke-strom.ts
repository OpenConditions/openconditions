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
  type TariffSource,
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
 * The locations with the EVSEs still there. The location list decides that:
 * one it calls `REMOVED` stays out whatever the status role says of it, a
 * newer active state included, until the list is read again and says
 * otherwise. A location left with none, or that lists none, is no charging
 * site. BFE's own map shows neither. Without `listedStates` the EVSEs come
 * without the state the list gives them, but for `PLANNED`, which is no live
 * one.
 */
function* standing(
  locations: Iterable<OcpiLocation>,
  listedStates: boolean,
): Generator<OcpiLocation, void> {
  for (const location of locations) {
    const evses = location.evses.flatMap((evse) => {
      const { status, ...rest } = evse;
      const code = status?.toUpperCase();
      if (code === "REMOVED") return [];
      return [listedStates || code === "PLANNED" ? evse : rest];
    });
    if (evses.length > 0) yield { ...location, evses };
  }
}

/**
 * The tariffs, one that does not say whether its prices include tax read as
 * `N/A`, which states nothing: OCPI 2.3.0 requires `tax_included`, so its
 * absence is not the "before tax" of the versions without the field.
 */
function* statedTariffs(tariffs: Iterable<TariffSource>): Generator<TariffSource, void> {
  for (const source of tariffs) {
    yield {
      ...source,
      read: () => {
        const tariff = source.read();
        return tariff.tax_included === undefined ? { ...tariff, tax_included: "N/A" } : tariff;
      },
    };
  }
}

/** The index without the locations' own states, for polls that read the changes alone. */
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
 * last compiled it: it is read, as of its own time, only where a whole status
 * list is at hand and has none for the EVSE. Its time can be later than that
 * of the status that replaced it, which would then be refused as the older of
 * the two. So without the list (the role failed and nothing is held) it is not
 * read and the stored states stand, and a poll of the changes, which cannot
 * tell an EVSE without a status from one that did not change, leaves it out.
 * Nor is there an index then: it would lack the listed states, and the next
 * list, read through it, would end those stored.
 */
export function parseIchTankeStrom(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const main = payloads["main"] ?? [];
  if (main.length === 0) return emptyParseOutput();
  const statusListed = (payloads["status"] ?? []).length > 0;
  const out = mapOcpi(
    feed,
    {
      locations: standing(locationsOf(feed.id, main), statusListed),
      rejected: 0,
      statuses: liveStatesOf(feed.id, payloads, statusKey),
      statusKey: (loc, evse) => locationUid(loc.country_code, loc.party_id, loc.id, evse.uid),
      tariffs: statedTariffs(tariffsOf(feed.id, payloads["tariffs"] ?? [])),
      ownTariffsOnly: true,
      tariffsLeftOut: tariffsLeftOut(feed, payloads),
    },
    ctx,
  );
  // That no state is read here does not say that any has ended.
  if (!statusListed) {
    delete out.statusIndex;
    out.publication = { featuresComplete: true, offersComplete: true, statesComplete: false };
  }
  return out;
}

/** The status-only reading of the `status` and `changes` roles: with the whole list, the full parse's. */
export function parseIchTankeStromStatus(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  const statusListed = (payloads["status"] ?? []).length > 0;
  return ocpiStatusReadings(
    feed,
    liveStatesOf(feed.id, payloads, statusKey),
    statusListed ? index : withoutListedStates(index),
    ctx,
  );
}
