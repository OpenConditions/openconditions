import {
  accountFor,
  countSkipped,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  readList,
  recordUnread,
  type StatusIndex,
  type StatusOutput,
} from "@openconditions/ingest-framework/importer";
import {
  digitrafficLocation,
  digitrafficStatuses,
  digitrafficTariffs,
  isRecord,
  OcpiDecodeError,
  type OcpiLocation,
  text,
} from "@openconditions/ocpi";
import type { ChargingReaderFeed } from "../feed-schema.js";
import {
  type EvseState,
  heldTariff,
  mapOcpi,
  ocpiStatusReadings,
  tariffsLeftOut,
  unreadSite,
} from "./ocpi.js";

/** The features of a `locations/all` feature collection. */
const featuresOf = (body: Buffer) => readList(body, "the location collection", "features");

/**
 * Why a feature the OCPI decoder refused was dropped: one with an id but no
 * point in its geometry has no geometry; anything else breaks the format.
 */
function refusedReason(feature: unknown): "no_geometry" | "malformed" {
  if (!isRecord(feature) || !isRecord(feature["properties"])) return "malformed";
  if (text(feature["properties"]["id"]) === undefined) return "malformed";
  const geometry = feature["geometry"];
  const coordinates = isRecord(geometry) ? geometry["coordinates"] : undefined;
  const [lon, lat] = Array.isArray(coordinates) ? coordinates : [];
  return typeof lat === "number" && typeof lon === "number" ? "malformed" : "no_geometry";
}

/** What the site of a refused feature is stored under, when it still gives its id. */
function refusedSite(feed: ChargingReaderFeed, feature: unknown): string | undefined {
  const properties = isRecord(feature) ? feature["properties"] : undefined;
  if (!isRecord(properties)) return undefined;
  const operator = isRecord(properties["operator"]) ? properties["operator"] : {};
  const raw = {
    id: properties["id"],
    country_code: operator["countryCode"],
    party_id: operator["partyId"],
  };
  return unreadSite(feed, raw, { ofParty: true });
}

/**
 * Fintraffic's AFIR charging network: OCPI locations as GeoJSON in `main`,
 * the EVSE statuses by eMI3 id in `status` (dated by the operator's own
 * time), and the tariff pages in `tariffs`; then the OCPI mapping. A feature
 * the decoder refuses is counted by why.
 */
export function parseDigitraffic(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const main = payloads["main"] ?? [];
  if (main.length === 0) return emptyParseOutput();
  const locations: OcpiLocation[] = [];
  for (const feature of main.flatMap(featuresOf)) {
    try {
      locations.push(digitrafficLocation(feature));
    } catch (error) {
      if (!(error instanceof OcpiDecodeError)) throw error;
      recordUnread(feed.id, refusedReason(feature), refusedSite(feed, feature));
    }
  }
  const statuses = statusesOf(feed.id, payloads["status"] ?? []);
  const tariffs = (payloads["tariffs"] ?? []).flatMap((body) => {
    const page = digitrafficTariffs(body, () => countSkipped(feed.id, "malformed"));
    accountFor(body);
    return page;
  });
  return mapOcpi(
    feed,
    {
      locations,
      rejected: 0,
      statuses,
      tariffs: tariffs.map(heldTariff),
      tariffsLeftOut: tariffsLeftOut(feed, payloads),
    },
    ctx,
  );
}

/** The EVSE statuses by eMI3 id; an entry without its id or status is malformed. */
function statusesOf(feedId: string, bodies: readonly Buffer[]): Map<string, EvseState> {
  const statuses = new Map<string, EvseState>();
  for (const body of bodies) {
    for (const { evseId, status, at } of digitrafficStatuses(body, () =>
      countSkipped(feedId, "malformed"),
    )) {
      statuses.set(evseId, at === undefined ? { status } : { status, at });
    }
    accountFor(body);
  }
  return statuses;
}

/** The status-only reading of Fintraffic's `status` role. */
export function parseDigitrafficStatus(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  return ocpiStatusReadings(feed, statusesOf(feed.id, payloads["status"] ?? []), index, ctx);
}
