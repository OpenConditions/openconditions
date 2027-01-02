import {
  accountFor,
  countSkipped,
  emptyParseOutput,
  type FeedPayloads,
  listedLicense,
  type ParseContext,
  type ParseOutput,
  type RecordSkipReason,
  recordOver,
  recordSkipped,
  recordUnread,
  type StatusIndex,
  type StatusOutput,
  UnlicensedSources,
} from "@openconditions/ingest-framework/importer";
import {
  CHARGING_BAY_DIRECTIONS,
  CHARGING_BAY_VEHICLE_TYPES,
  CONNECTOR_POWER_TYPES,
  CONNECTOR_STANDARDS,
  EVSE_BAY_POSITIONS,
  EVSE_PARKING_RESTRICTIONS,
  OCPI_EVSE_STATUSES,
  OCPI_FACILITIES,
  OCPI_IMAGE_CATEGORIES,
  OCPI_PARKING_TYPES,
} from "@openconditions/model-charging";
import {
  connectorPowerKw,
  isRecord,
  normaliseLocation,
  normaliseTariff,
  type OcpdbSource,
  OcpiDecodeError,
  type OcpiEvse,
  type OcpiImage,
  type OcpiListEntry,
  type OcpiLocation,
  type OcpiOpeningTimes,
  type OcpiParking,
  type OcpiTariff,
  ocpdbAssociations,
  ocpdbSources,
  ocpiListEntries,
  type RawRecord,
  text,
} from "@openconditions/ocpi";
import { colocateSites } from "../colocate.js";
import { ocpiEnergyMix } from "../energy-mix.js";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { osmOpeningHours } from "../hours.js";
import { languageOf, own, reserveKey, siteId, type Upstream } from "../records.js";
import {
  type BayInput,
  type BayPosition,
  bayKey,
  type ConnectorInput,
  type EvseInput,
  type EvseStatus,
  emi3Of,
  evseKey,
  type ImageCategory,
  type ImageInput,
  instantIn,
  type Lifecycle,
  type ParkingType,
  type PowerType,
  type SiteInput,
  type StatusScheduleInput,
  siteDraft,
  statusIsLive,
} from "../site.js";
import { indexStatus, type StatusIndexDraft, statusReader } from "../status.js";
import { pricedInText, tariffDraft, tariffUnreadValues, unreadableTariff } from "../tariff.js";

/** The live state a status payload gives an EVSE, by uid. */
export interface EvseState {
  status: string;
  /**
   * When the source last changed the status, as published (naive local time
   * is the publisher's): the reading's time, and its age limit.
   */
  at?: string;
}

/**
 * A tariff by what a connector finds it by, read when a site needs it: NDW
 * publishes over 100,000, more on the heap at once than all its sites.
 */
export interface TariffSource extends Pick<OcpiTariff, "id" | "party_id" | "country_code"> {
  read(): OcpiTariff;
}

const tariffSource = (tariff: OcpiTariff, read: () => OcpiTariff): TariffSource => ({
  id: tariff.id,
  ...(tariff.party_id === undefined ? {} : { party_id: tariff.party_id }),
  ...(tariff.country_code === undefined ? {} : { country_code: tariff.country_code }),
  read,
});

/** A tariff already read, as {@link OcpiInput} takes it. */
export const heldTariff = (tariff: OcpiTariff): TariffSource => tariffSource(tariff, () => tariff);

/** What the OCPI mapping reads: the locations and what the other roles add to them. */
export interface OcpiInput {
  /** Read once, one at a time: a register's locations need not be on the heap together. */
  locations: Iterable<OcpiLocation>;
  /**
   * Locations the decoder could not read and did not record a skip reason
   * for; `parseOcpi` records each under its reason and passes none.
   */
  rejected: number;
  /** Live states by EVSE uid (or `statusKey`), overriding the locations' own. */
  statuses: ReadonlyMap<string, EvseState>;
  /** What `statuses` and the status index name an EVSE by, where its uid alone is not unique. */
  statusKey?: (loc: OcpiLocation, evse: OcpiEvse) => string;
  tariffs: Iterable<TariffSource>;
  /**
   * A tariff id resolves only among its location's own party's tariffs, even
   * when one other party alone publishes it: the feed names every tariff's party.
   */
  ownTariffsOnly?: boolean;
  /** OCPDB: the tariff ids of each EVSE uid, which its connectors' own ids do not resolve to. */
  associations?: ReadonlyMap<string, string[]>;
  /** OCPDB: every upstream source a location's `source` can name. */
  sources?: ReadonlyMap<string, OcpdbSource>;
  /**
   * The tariffs could not be read, though the source has them: each connector
   * keeps the ids it names, for the publication to match to the stored offers.
   */
  tariffsLeftOut?: boolean;
}

/** Publishers that write times without a zone, and the zone they mean. */
const PUBLISHER_ZONES: Readonly<Record<string, string>> = { gr: "UTC", lt: "Europe/Vilnius" };

const STANDARDS = new Map<string, string>(CONNECTOR_STANDARDS.map((s) => [s.toUpperCase(), s]));
const POWER_TYPES: ReadonlySet<string> = new Set(CONNECTOR_POWER_TYPES);

/** States that say nothing live: a register's row, or a point not yet built. */
const NOT_LIVE = new Set(["STATIC", "PLANNED"]);

/** An EVSE state the mapping reads: one of OCPI's, or OCPDB's `STATIC`. */
const knownState = (status: string) => {
  const code = status.toUpperCase();
  return NOT_LIVE.has(code) || typeof own(OCPI_EVSE_STATUSES, code) === "string";
};

/** OCPI's parking restrictions, 2.3.0's included, as the EVSE model names them. */
const PARKING_RESTRICTIONS: ReadonlySet<string> = new Set(
  EVSE_PARKING_RESTRICTIONS.map((r) => r.toUpperCase()),
);

const BAY_VEHICLE_TYPES: ReadonlySet<string> = new Set(
  CHARGING_BAY_VEHICLE_TYPES.map((t) => t.toUpperCase()),
);
const BAY_DIRECTIONS: ReadonlySet<string> = new Set(
  CHARGING_BAY_DIRECTIONS.map((d) => d.toUpperCase()),
);
const BAY_POSITIONS: ReadonlySet<string> = new Set(EVSE_BAY_POSITIONS.map((p) => p.toUpperCase()));

const imageOf = (image: OcpiImage, category: ImageCategory): ImageInput => ({
  url: image.url,
  category,
  ...(image.thumbnail === undefined ? {} : { thumbnail: image.thumbnail }),
  ...(image.type === undefined ? {} : { format: image.type }),
  ...(image.width === undefined ? {} : { width: image.width }),
  ...(image.height === undefined ? {} : { height: image.height }),
});

/** The images of a record whose category OCPI defines; another category is counted in `unread`. */
function imagesOf(images: readonly OcpiImage[] | undefined, unread: () => void): ImageInput[] {
  return (images ?? []).flatMap((image) => {
    const category = own(OCPI_IMAGE_CATEGORIES, image.category);
    if (category === undefined) {
      unread();
      return [];
    }
    return [imageOf(image, category as ImageCategory)];
  });
}

/** A business's logo, which says whose logo it is by where it stands. */
const logoOf = (details: OcpiLocation["operator"], category: ImageCategory): ImageInput[] =>
  details?.logo === undefined ? [] : [imageOf(details.logo, category)];

const businessOf = (details: OcpiLocation["operator"]): SiteInput["operator"] =>
  details === undefined ? undefined : { name: details.name, website: details.website };

const displayTexts = (list: readonly { language: string; text: string }[] | undefined) =>
  (list ?? []).map((t) => ({ lang: languageOf(t.language), text: t.text }));

/** A length OCPI gives in centimetres, in metres. */
const centimetres = (cm: number | undefined) =>
  cm === undefined ? undefined : { value: cm / 100, unit: "m" };

/**
 * A 2.3.0 parking place as a charging bay: lengths in metres, the weight in
 * kilograms, the time limit in minutes. A vehicle type or direction OCPI does
 * not define is left out and counted in `unread`.
 */
function bayOf(place: OcpiParking, unread: () => void): BayInput {
  const vehicleTypes = (place.vehicle_types ?? []).flatMap((t) => {
    if (BAY_VEHICLE_TYPES.has(t)) return [t.toLowerCase()];
    unread();
    return [];
  });
  const direction = place.direction;
  if (direction !== undefined && !BAY_DIRECTIONS.has(direction)) unread();
  const quantities: Record<string, { value: number; unit: string } | undefined> = {
    maxVehicleWeight:
      place.max_vehicle_weight === undefined
        ? undefined
        : { value: place.max_vehicle_weight, unit: "kg" },
    maxVehicleHeight: centimetres(place.max_vehicle_height),
    maxVehicleLength: centimetres(place.max_vehicle_length),
    maxVehicleWidth: centimetres(place.max_vehicle_width),
    length: centimetres(place.parking_space_length),
    width: centimetres(place.parking_space_width),
    timeLimit:
      place.time_limit === undefined ? undefined : { value: place.time_limit, unit: "min" },
  };
  const flags: Record<string, boolean | undefined> = {
    restrictedToType: place.restricted_to_type,
    reservationRequired: place.reservation_required,
    dangerousGoodsAllowed: place.dangerous_goods_allowed,
    driveThrough: place.drive_through,
    roofed: place.roofed,
    lighting: place.lighting,
    refrigerationOutlet: place.refrigeration_outlet,
  };
  return {
    key: place.id,
    ...(place.physical_reference === undefined
      ? {}
      : { physicalReference: place.physical_reference }),
    images: imagesOf(place.images, unread),
    details: {
      ...(vehicleTypes.length === 0 ? {} : { vehicleTypes: [...new Set(vehicleTypes)] }),
      ...Object.fromEntries(Object.entries(flags).filter(([, v]) => v !== undefined)),
      ...Object.fromEntries(Object.entries(quantities).filter(([, v]) => v !== undefined)),
      ...(direction !== undefined && BAY_DIRECTIONS.has(direction)
        ? { direction: direction.toLowerCase() }
        : {}),
      ...(place.standards === undefined ? {} : { standards: place.standards }),
      ...(place.apds_reference === undefined ? {} : { apdsReference: place.apds_reference }),
    },
  };
}

/** OCPI 2.3.0 `ConnectorCapability` values: ISO 15118-2 and -20 Plug & Charge. */
const PLUG_AND_CHARGE: ReadonlySet<string> = new Set([
  "ISO_15118_2_PLUG_AND_CHARGE",
  "ISO_15118_20_PLUG_AND_CHARGE",
]);

function upstreamOf(
  uid: string,
  sources: ReadonlyMap<string, OcpdbSource> | undefined,
  recordId?: string,
): Upstream {
  const source = sources?.get(uid);
  const license = listedLicense(source?.license, source?.licenseUrl);
  return [
    {
      publisher: source?.contributor ?? source?.name ?? uid,
      ...(recordId === undefined ? {} : { recordId }),
      ...(typeof license === "object" ? { license: license.id } : {}),
    },
  ];
}

/** What a location's party qualifies its id with (`NL*CKE*`); undefined when it names none. */
export const partyPrefix = (
  loc: Pick<OcpiLocation, "country_code" | "party_id">,
): string | undefined =>
  loc.country_code !== undefined && loc.party_id !== undefined
    ? `${loc.country_code}*${loc.party_id}*`
    : undefined;

/** An EVSE's uid with its location, where some parties give one uid at two locations. */
export const locationUid = (country = "", party = "", location = "", uid = "") =>
  JSON.stringify([country, party, location, uid]);

/**
 * A location's id within the feed: party-qualified (`NL*CKE*238`) where the
 * location names its party, since two parties may use one id.
 */
export const stationIdOf = (loc: Pick<OcpiLocation, "id" | "country_code" | "party_id">) =>
  `${partyPrefix(loc) ?? ""}${loc.id}`;

/**
 * What the site of a location the decoder refuses is stored under, when it still gives its
 * id. Its party is part of that, so a list whose locations name theirs (`ofParty`) has to
 * give it, and one that nobody can read leaves the location without a name.
 */
export function unreadSite(
  feed: Pick<ChargingReaderFeed, "id">,
  raw: unknown,
  { ofParty = false }: { ofParty?: boolean } = {},
): string | undefined {
  if (!isRecord(raw)) return undefined;
  const id = text(raw["id"]);
  const country_code = text(raw["country_code"])?.toUpperCase();
  const party_id = text(raw["party_id"])?.toUpperCase();
  const garbled = (value: unknown) =>
    value != null && typeof value !== "string" && text(value) === undefined;
  if (id === undefined || garbled(raw["country_code"]) || garbled(raw["party_id"]))
    return undefined;
  const loc = {
    id,
    ...(country_code === undefined ? {} : { country_code }),
    ...(party_id === undefined ? {} : { party_id }),
  };
  return ofParty && partyPrefix(loc) === undefined ? undefined : siteId(feed, stationIdOf(loc));
}

/** Skips a location the decoder refuses, and ends its site where the location says that it is gone. */
export function skipLocation(
  feed: Pick<ChargingReaderFeed, "id">,
  reason: RecordSkipReason,
  raw: unknown,
  site: string | undefined,
): void {
  const evses = isRecord(raw) && Array.isArray(raw["evses"]) ? raw["evses"] : [];
  const removed = (evse: unknown) =>
    isRecord(evse) && text(evse["status"])?.toUpperCase() === "REMOVED";
  const over =
    isRecord(raw) && (raw["publish"] === false || (evses.length > 0 && evses.every(removed)));
  if (site !== undefined && over) recordOver(feed.id, site, reason);
  else recordUnread(feed.id, reason, site);
}

function hoursOf(times: OcpiOpeningTimes | undefined): string | undefined {
  if (times === undefined) return undefined;
  if (times.twentyfourseven) return "24/7";
  return osmOpeningHours(
    (times.regular_hours ?? []).map((h) => ({
      day: h.weekday,
      from: h.period_begin,
      to: h.period_end,
    })),
  );
}

/**
 * The tariff a connector of `loc` names by `id`: the only one with that id,
 * else the one of the location's own party (two parties may publish one id).
 * With `ownOnly`, only ever one of the location's own country and party.
 */
function tariffResolver(tariffs: Iterable<TariffSource>, ownOnly = false) {
  const byId = new Map<string, TariffSource[]>();
  for (const tariff of tariffs) byId.set(tariff.id, [...(byId.get(tariff.id) ?? []), tariff]);
  return (id: string, loc: OcpiLocation): TariffSource | undefined => {
    const candidates = byId.get(id) ?? [];
    if (ownOnly) {
      return candidates.find(
        (t) =>
          t.party_id !== undefined &&
          t.party_id === loc.party_id &&
          t.country_code !== undefined &&
          t.country_code === loc.country_code,
      );
    }
    if (candidates.length === 1) return candidates[0];
    return candidates.find(
      (t) =>
        t.party_id === loc.party_id &&
        (t.country_code === undefined || t.country_code === loc.country_code),
    );
  };
}

/**
 * A connector as the model holds it. A standard, format or power type OCPI
 * does not define is left out (an unknown standard is `UNKNOWN`) and counted
 * in `unread`; one the publisher did not set is not.
 */
function connectorOf(
  connector: OcpiEvse["connectors"][number],
  tariffIds: string[],
  unread: () => void,
): ConnectorInput {
  const format = connector.format?.toLowerCase();
  const powerType = connector.power_type?.toUpperCase();
  const power = connectorPowerKw(connector);
  const standard = STANDARDS.get(connector.standard?.toUpperCase() ?? "");
  if (connector.standard !== undefined && standard === undefined) unread();
  if (format !== undefined && format !== "socket" && format !== "cable") unread();
  if (powerType !== undefined && !POWER_TYPES.has(powerType)) unread();
  return {
    id: connector.id,
    standard: standard ?? "UNKNOWN",
    ...(format === "socket" || format === "cable" ? { format } : {}),
    ...(powerType !== undefined && POWER_TYPES.has(powerType)
      ? { powerType: powerType as PowerType }
      : {}),
    ...(power === undefined ? {} : { maxPowerKw: power }),
    ...(connector.max_voltage === undefined ? {} : { maxVoltage: connector.max_voltage }),
    ...(connector.max_amperage === undefined ? {} : { maxAmperage: connector.max_amperage }),
    ...(connector.terms_and_conditions === undefined
      ? {}
      : { termsUrl: connector.terms_and_conditions }),
    ...(tariffIds.length === 0 ? {} : { tariffIds }),
  };
}

/**
 * The planned statuses of an EVSE, its period read in the location's zone;
 * a status OCPI does not define is left out and counted in `unread`.
 */
function scheduleOf(evse: OcpiEvse, zone: string, unread: () => void): StatusScheduleInput[] {
  return (evse.status_schedule ?? []).flatMap((s) => {
    const status = own(OCPI_EVSE_STATUSES, s.status);
    const start = instantIn(zone, s.period_begin);
    const end = s.period_end === undefined ? undefined : instantIn(zone, s.period_end);
    if (typeof status !== "string") unread();
    if (typeof status !== "string" || start === undefined) return [];
    return [{ start, ...(end === undefined ? {} : { end }), status: status as EvseStatus }];
  });
}

/** A tariff with its validity read in the publisher's zone, as the offer carries it in UTC. */
const zonedTariff = (tariff: OcpiTariff, zone: string): OcpiTariff => {
  const start = instantIn(zone, tariff.start_date_time);
  const end = instantIn(zone, tariff.end_date_time);
  const { start_date_time: _start, end_date_time: _end, ...rest } = tariff;
  return {
    ...rest,
    ...(start === undefined ? {} : { start_date_time: start }),
    ...(end === undefined ? {} : { end_date_time: end }),
  };
};

/**
 * Keep literal UIDs first, then assign escaped UIDs in a stable order. Bays
 * share the namespace. Status and tariff lookups still use the raw UIDs.
 */
function pointKeys(evses: readonly OcpiEvse[], parking: OcpiLocation["parking_places"]) {
  const reserved = new Set((parking ?? []).map((p) => bayKey(p.id)));
  const uids = new Set(evses.map((e) => e.uid));
  const collisions: string[] = [];
  for (const uid of [...uids].sort()) {
    const key = evseKey(uid);
    if (reserved.has(key) || (uid !== key && uids.has(key))) collisions.push(uid);
    else reserved.add(key);
  }
  // An escaped UID can itself occupy a suffix. Reserve all originals first.
  return new Map(collisions.map((uid) => [uid, reserveKey(reserved, evseKey(uid))]));
}

const NO_SOURCES = "ocpi: locations without the list of their sources";

/**
 * OCPI locations as charging sites: an EVSE per charge point (removed ones
 * left out, and a location whose points are all removed with them), its
 * connectors below it, the site's tariffs as offers its connectors name, and
 * a status reading per EVSE whose state is live, read as of its
 * `status_last_updated` (else `last_updated`; else the fetch). A
 * register's `STATIC` row and a `PLANNED` point have no live state: the
 * first is no reading, the second the EVSE's lifecycle; a status its source
 * last changed more than 30 days back is no reading either. Aggregated rows
 * (OCPDB) credit the upstream source they name, which also qualifies their
 * provider id. One operator's locations within 15 m are one site. The status
 * index names every EVSE that is neither removed nor planned by its uid, or
 * by the input's `statusKey`. A
 * tariff with restrictions that cannot be read is no offer and no connector's
 * tariff, and is skipped once as `malformed`. An enumerated value OCPI does
 * not define, or the model has no place for, is left out and skipped as
 * `unknown_value`, a tariff's once however many sites name it. Where the
 * tariffs were left out, the connectors name theirs all the same
 * (`offersNamedOnly`).
 */
export function mapOcpi(
  feed: ChargingReaderFeed,
  input: OcpiInput,
  ctx: ParseContext,
): ParseOutput {
  // A list that names nobody is no answer, or it would leave every location out.
  if (input.sources?.size === 0) throw new Error(NO_SOURCES);
  const out = emptyParseOutput();
  const resolve = tariffResolver(input.tariffs, input.ownTariffsOnly);
  const index: StatusIndexDraft = new Map();
  const seen = new Set<string>();
  const unreadable = new Set<TariffSource>();
  const inspected = new Set<TariffSource>();
  const barred = new Set<TariffSource>();
  const unlicensed = new UnlicensedSources(feed.id);
  /**
   * Leaves out a record of an OCPDB source whose licence keeps it from others,
   * or that the list of sources does not name, and one that names no source. A
   * source that is listed as having no licence is under the bundle's.
   */
  const leftOut = (uid: string | undefined, featureId?: string): boolean => {
    if (input.sources === undefined) return false;
    const source = uid === undefined ? undefined : input.sources.get(uid);
    if (source === undefined) {
      unlicensed.leaveOutUnlisted(uid, featureId);
      return true;
    }
    const standing = listedLicense(source.license, source.licenseUrl);
    if (standing === "none" || typeof standing === "object") return false;
    unlicensed.leaveOut(standing, source.name, source.license ?? source.licenseUrl, featureId);
    return true;
  };
  if (input.tariffsLeftOut) out.offersNamedOnly = true;
  let unknown = 0;
  const unread = () => {
    unknown++;
  };
  for (const loc of input.locations) {
    const stationId = stationIdOf(loc);
    if (loc.publish === false) {
      recordOver(feed.id, siteId(feed, stationId));
      continue;
    }
    if (seen.has(stationId)) continue;
    seen.add(stationId);
    if (leftOut(loc.source, siteId(feed, stationId))) continue;
    const naive = own(PUBLISHER_ZONES, feed.region);
    const zone = naive ?? loc.time_zone ?? "UTC";
    const point: [number, number] = [loc.coordinates.longitude, loc.coordinates.latitude];

    const upstream =
      loc.source === undefined ? undefined : upstreamOf(loc.source, input.sources, loc.original_id);
    const evses: (OcpiEvse & { state?: EvseState })[] = [];
    const keys = pointKeys(loc.evses, loc.parking_places);
    for (const evse of loc.evses) {
      const own = ownState(evse);
      if (own !== undefined && !knownState(own.status)) unread();
      const statusKey = input.statusKey?.(loc, evse) ?? evse.uid;
      const state = input.statuses.get(statusKey) ?? own;
      if (state?.status.toUpperCase() === "REMOVED") continue;
      evses.push(state === undefined ? evse : { ...evse, state });
      // A point being built takes its live state from the next full parse.
      if (state?.status.toUpperCase() === "PLANNED") continue;
      const read = own !== undefined && readable(own, zone, ctx.fetchedAt) ? own : undefined;
      indexStatus(index, statusKey, {
        stationId,
        evseKey: keys.get(evse.uid) ?? evse.uid,
        point,
        timeZone: zone,
        ...(upstream === undefined ? {} : { upstream: structuredClone(upstream) }),
        ...(read === undefined
          ? {}
          : {
              snapshotStatus: read.status,
              ...(read.at === undefined ? {} : { snapshotAt: read.at }),
            }),
      });
    }
    // Every charge point taken away: the location is gone, as one not to be published.
    if (loc.evses.length > 0 && evses.length === 0) {
      recordOver(feed.id, siteId(feed, stationId));
      continue;
    }

    // The site's tariffs, and per EVSE the ids its connectors name.
    const tariffs = new Map<string, TariffSource>();
    const named = (evse: OcpiEvse, connector: OcpiEvse["connectors"][number]) => {
      const ids = input.associations
        ? (input.associations.get(evse.uid) ?? [])
        : (connector.tariff_ids ?? []);
      return ids.flatMap((id) => {
        const tariff = resolve(id, loc);
        if (tariff === undefined) return input.tariffsLeftOut ? [id] : [];
        tariffs.set(tariff.id, tariff);
        return [tariff.id];
      });
    };
    const evseInputs: EvseInput[] = evses.map((evse) => {
      const restrictions = (evse.parking_restrictions ?? []).flatMap((r) => {
        if (PARKING_RESTRICTIONS.has(r.toUpperCase())) return [r.toLowerCase()];
        unread();
        return [];
      });
      const bays = (evse.parking ?? []).map((p) => {
        const position = p.evse_position;
        if (position !== undefined && !BAY_POSITIONS.has(position)) unread();
        return {
          key: p.parking_id,
          ...(position !== undefined && BAY_POSITIONS.has(position)
            ? { position: position.toLowerCase() as BayPosition }
            : {}),
        };
      });
      const schedule = scheduleOf(evse, zone, unread);
      const images = imagesOf(evse.images, unread);
      const directions = displayTexts(evse.directions);
      return {
        key: keys.get(evse.uid) ?? evse.uid,
        ...(emi3Of(evse.evse_id) === undefined ? {} : { evseId: evse.evse_id }),
        ...(evse.uid === evse.evse_id ? {} : { uid: evse.uid }),
        ...(evse.state?.status.toUpperCase() === "PLANNED"
          ? { lifecycle: "planned" as Lifecycle }
          : {}),
        ...(evse.capabilities === undefined ? {} : { capabilities: evse.capabilities }),
        ...(restrictions.length === 0 ? {} : { parkingRestrictions: restrictions }),
        ...(evse.coordinates === undefined
          ? {}
          : { position: [evse.coordinates.longitude, evse.coordinates.latitude] }),
        ...(evse.floor_level === undefined ? {} : { floorLevel: evse.floor_level }),
        ...(evse.physical_reference === undefined
          ? {}
          : { physicalReference: evse.physical_reference }),
        ...(directions.length === 0 ? {} : { directions }),
        ...(schedule.length === 0 ? {} : { statusSchedule: schedule }),
        ...(bays.length === 0 ? {} : { bays }),
        ...(evse.accepted_service_providers === undefined
          ? {}
          : { acceptedServiceProviders: evse.accepted_service_providers }),
        ...(images.length === 0 ? {} : { images }),
        connectors: evse.connectors.map((c) => connectorOf(c, named(evse, c), unread)),
      };
    });
    // ISO 15118 Plug & Charge on any connector is a way to start charging at the site.
    const connectorCapabilities = evses.flatMap((e) =>
      e.connectors.flatMap((c) => c.capabilities ?? []),
    );
    const plugAndCharge = connectorCapabilities.some((c) => PLUG_AND_CHARGE.has(c));
    for (const capability of connectorCapabilities) if (!PLUG_AND_CHARGE.has(capability)) unread();

    const offered = new Set<string>();
    // The prices only a text gives, by its language: no offer can state them.
    const priceTexts = new Map<string, Set<string>>();
    for (const source of tariffs.values()) {
      const tariff = source.read();
      if (!inspected.has(source)) {
        inspected.add(source);
        if (leftOut(tariff.source)) barred.add(source);
        else unknown += tariffUnreadValues(tariff);
      }
      if (barred.has(source)) continue;
      if (unreadableTariff(tariff)) {
        unreadable.add(source);
        continue;
      }
      if (pricedInText(tariff)) {
        for (const { lang, text } of displayTexts(tariff.tariff_alt_text))
          priceTexts.set(lang, (priceTexts.get(lang) ?? new Set()).add(text));
        continue;
      }
      const offer = tariffDraft(feed, stationId, zonedTariff(tariff, zone), {
        fetchedAt: ctx.fetchedAt,
        point,
        ...(tariff.source === undefined
          ? {}
          : { upstream: upstreamOf(tariff.source, input.sources) }),
      });
      if (offer === undefined) continue;
      offered.add(tariff.id);
      out.offers.push(offer);
    }
    for (const evse of evseInputs) {
      for (const connector of evse.connectors) {
        const ids = (connector.tariffIds ?? []).filter(
          (id) => offered.has(id) || input.tariffsLeftOut === true,
        );
        if (ids.length === 0) delete connector.tariffIds;
        else connector.tariffIds = ids;
      }
    }

    const amenities = (loc.facilities ?? []).flatMap((f) => {
      const amenity = own(OCPI_FACILITIES, f.toUpperCase());
      if (typeof amenity === "string") return [amenity];
      unread();
      return [];
    });
    const parkingType = own(OCPI_PARKING_TYPES, loc.parking_type?.toUpperCase());
    if (loc.parking_type !== undefined && parkingType === undefined) unread();
    const hours = hoursOf(loc.opening_times);
    // Exceptional periods are UTC, though a publisher writing naive local time means its own.
    const exceptions = [
      ...(loc.opening_times?.exceptional_openings ?? []).map((p) => ({ ...p, open: true })),
      ...(loc.opening_times?.exceptional_closings ?? []).map((p) => ({ ...p, open: false })),
    ].flatMap((p) => {
      const start = instantIn(naive ?? "UTC", p.period_begin);
      const end = instantIn(naive ?? "UTC", p.period_end);
      return start === undefined || end === undefined ? [] : [{ start, end, open: p.open }];
    });
    const images = [
      ...imagesOf(loc.images, unread),
      ...logoOf(loc.operator, "operator_logo"),
      ...logoOf(loc.owner, "owner_logo"),
      // The image categories name no suboperator's logo; it is another image of the site.
      ...logoOf(loc.suboperator, "other"),
    ];
    const bays = (loc.parking_places ?? []).map((p) => bayOf(p, unread));
    const energyMix = ocpiEnergyMix(loc.energy_mix, unread);
    const directions = displayTexts(loc.directions);
    const relatedLocations = (loc.related_locations ?? []).map((r) => ({
      point: [r.longitude, r.latitude] as [number, number],
      ...(r.name === undefined ? {} : { name: displayTexts([r.name]) }),
    }));
    const lifecycle: Lifecycle | undefined =
      evses.length > 0 && evseInputs.every((e) => e.lifecycle === "planned")
        ? "planned"
        : undefined;
    const site: SiteInput = {
      stationId,
      ...(upstream === undefined
        ? {}
        : { providerAuthority: `${feed.id}/${loc.source}`, upstream }),
      // A row relayed from the BNetzA register keeps the register's device id.
      ...(loc.source === "bnetza_api" && loc.original_id !== undefined
        ? { externalIds: [{ scheme: "bnetza", id: loc.original_id }] }
        : {}),
      point,
      ...(loc.name === undefined ? {} : { name: loc.name }),
      operator: businessOf(loc.operator),
      owner: businessOf(loc.owner),
      suboperator: businessOf(loc.suboperator),
      address: {
        street: loc.address,
        postalCode: loc.postal_code,
        city: loc.city,
        region: loc.state,
        country: loc.country ?? loc.country_code,
      },
      ...(hours === undefined ? {} : { openingHoursOsm: hours }),
      ...(exceptions.length === 0 ? {} : { openingExceptions: exceptions }),
      ...(loc.charging_when_closed === undefined
        ? {}
        : { chargingWhenClosed: loc.charging_when_closed }),
      ...(loc.time_zone === undefined ? {} : { timeZone: loc.time_zone }),
      ...(lifecycle === undefined ? {} : { lifecycle }),
      ...(plugAndCharge ? { authentication: ["plug_and_charge" as const] } : {}),
      ...(parkingType === undefined ? {} : { parkingType: parkingType as ParkingType }),
      ...(amenities.length === 0 ? {} : { amenities }),
      ...(images.length === 0 ? {} : { images }),
      ...(energyMix === undefined ? {} : { energyMix }),
      tariffText: [...priceTexts].map(([lang, texts]) => ({ lang, text: [...texts].join("\n") })),
      ...(loc.help_phone === undefined ? {} : { hotline: loc.help_phone }),
      ...(directions.length === 0 ? {} : { directions }),
      ...(relatedLocations.length === 0 ? {} : { relatedLocations }),
      evses: evseInputs,
      ...(bays.length === 0 ? {} : { bays }),
    };
    out.features.push(siteDraft(feed, site, ctx.fetchedAt));
  }
  out.rejected = input.rejected;
  if (input.sources !== undefined) unlicensed.stateIn(out);
  countSkipped(feed.id, "malformed", unreadable.size);
  recordSkipped(feed.id, "unknown_value", unknown);
  out.statusIndex = index;
  colocateSites(out);
  out.observations = ocpiStatusReadings(feed, input.statuses, index, ctx).observations;
  return out;
}

/** The state an EVSE's location gives it itself, when it gives one. */
const ownState = (evse: OcpiEvse): EvseState | undefined =>
  evse.status === undefined
    ? undefined
    : { status: evse.status, at: evse.status_last_updated ?? evse.last_updated };

/**
 * The reading's status of a state still read at `fetchedAt`; undefined for
 * none. A point planned or removed reads as such, not as nothing, so that a
 * status-only poll replaces the live state it had.
 */
function liveStatus(state: EvseState, zone: string, fetchedAt: string): EvseStatus | undefined {
  const code = state.status.toUpperCase();
  if (code === "STATIC") return undefined;
  const status = own(OCPI_EVSE_STATUSES, code);
  if (typeof status !== "string") return undefined;
  if (!statusIsLive(instantIn(zone, state.at), fetchedAt)) return undefined;
  return status as EvseStatus;
}

/** Whether a location's own state is a live one, to read where the status role gives none. */
const readable = (state: EvseState, zone: string, fetchedAt: string) => {
  const status = liveStatus(state, zone, fetchedAt);
  return status !== undefined && status !== "planned" && status !== "removed";
};

/**
 * A status reading per indexed EVSE whose live state is read: the status
 * role's by uid, else the state its location gave it, as of the time the
 * state carries (the fetch without one). A
 * register's `STATIC` row and a status last changed more than 30 days back
 * are no reading. The index holds no point its full parse found `PLANNED` or
 * `REMOVED`, so one read as such here became so since: its reading says it is
 * no longer live, until the next full parse. A status of a uid the index
 * does not hold is rejected, and one OCPI does not define is skipped as
 * `unknown_value`.
 */
export function ocpiStatusReadings(
  feed: ChargingReaderFeed,
  statuses: ReadonlyMap<string, EvseState>,
  index: StatusIndex,
  ctx: ParseContext,
): StatusOutput {
  const reader = statusReader(feed, ctx);
  for (const [uid, subjects] of index) {
    const role = statuses.get(uid);
    for (const subject of subjects) {
      const state =
        role ??
        (subject.snapshotStatus === undefined
          ? undefined
          : {
              status: subject.snapshotStatus,
              ...(subject.snapshotAt === undefined ? {} : { at: subject.snapshotAt }),
            });
      if (state === undefined) continue;
      const zone = subject.timeZone ?? "UTC";
      const status = liveStatus(state, zone, ctx.fetchedAt);
      if (status !== undefined) reader.read(subject, status, instantIn(zone, state.at));
    }
  }
  for (const uid of statuses.keys()) if (!index.has(uid)) reader.reject();
  recordSkipped(
    feed.id,
    "unknown_value",
    [...statuses.values()].filter((s) => !knownState(s.status)).length,
  );
  return reader.output();
}

/** The status-only reading of an OCPI feed's `status` role. */
export function parseOcpiStatus(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  return ocpiStatusReadings(feed, liveStatesOf(feed.id, payloads), index, ctx);
}

/**
 * The records of the list bodies, read as they are consumed and each with
 * its bytes; one `normalise` refuses is `refused` under the decoder's reason.
 */
function* recordsOf<T>(
  bodies: readonly Buffer[],
  normalise: (raw: unknown) => T,
  refused: (reason: OcpiDecodeError["reason"], raw: unknown) => void,
): Generator<OcpiListEntry<T>, void> {
  for (const body of bodies) {
    for (const { value, bytes } of ocpiListEntries<unknown>(body)) {
      let record: T;
      try {
        record = normalise(value);
      } catch (error) {
        if (!(error instanceof OcpiDecodeError)) throw error;
        refused(error.reason, value);
        continue;
      }
      yield { value: record, bytes };
    }
    accountFor(body);
  }
}

/** The locations of the list bodies, one at a time; one the decoder refuses is skipped. */
export function* locationsOf(
  feedId: string,
  bodies: readonly Buffer[],
): Generator<OcpiLocation, void> {
  const feed = { id: feedId };
  const refused: [reason: OcpiDecodeError["reason"], raw: unknown][] = [];
  let ofParty = false;
  const refuse = (...one: (typeof refused)[number]) => refused.push(one);
  for (const { value } of recordsOf(bodies, normaliseLocation, refuse)) {
    ofParty ||= partyPrefix(value) !== undefined;
    yield value;
  }
  for (const [reason, raw] of refused)
    skipLocation(feed, reason, raw, unreadSite(feed, raw, { ofParty }));
}

/**
 * Reads a tariff from its bytes, and keeps it from the second read on: the
 * offers of every site that names it then share one decoded copy of its
 * texts, and one that a single site names is not held beside its offer.
 */
function rereadTariff(bytes: Buffer): () => OcpiTariff {
  let read = false;
  let shared: OcpiTariff | undefined;
  return () => {
    if (shared !== undefined) return shared;
    const tariff = normaliseTariff(JSON.parse(bytes.toString("utf8")));
    if (read) shared = tariff;
    read = true;
    return tariff;
  };
}

/** Every tariff is read once here, so an unreadable one is skipped, and again where sites name it. */
export function* tariffsOf(
  feedId: string,
  bodies: readonly Buffer[],
): Generator<TariffSource, void> {
  const refused = (reason: OcpiDecodeError["reason"]) => countSkipped(feedId, reason);
  for (const { value, bytes } of recordsOf(bodies, normaliseTariff, refused)) {
    yield tariffSource(value, rereadTariff(bytes));
  }
}

const uidOf = (raw: RawRecord) => text(raw["uid"]) ?? text(raw["evse_id"]);

/**
 * The live states of a poll by uid, or by what `keyOf` reads from a record:
 * the `status` list, then each answer of `changes` since it, oldest first, so
 * an EVSE's latest change stands.
 */
export function liveStatesOf(
  feedId: string,
  payloads: FeedPayloads,
  keyOf: (raw: RawRecord) => string | undefined = uidOf,
): Map<string, EvseState> {
  return statusesOf(feedId, [...(payloads["status"] ?? []), ...(payloads["changes"] ?? [])], keyOf);
}

/**
 * The bare EVSEs of a status endpoint (OCPDB's `evses`) as live states by
 * `keyOf`; an entry without a key or status is skipped as `malformed`.
 */
function statusesOf(
  feedId: string,
  bodies: readonly Buffer[],
  keyOf: (raw: RawRecord) => string | undefined,
): Map<string, EvseState> {
  const states = new Map<string, EvseState>();
  for (const body of bodies) {
    for (const { value: raw } of ocpiListEntries<unknown>(body)) {
      const key = isRecord(raw) ? keyOf(raw) : undefined;
      const status = isRecord(raw) ? text(raw["status"])?.toUpperCase() : undefined;
      if (!isRecord(raw) || key === undefined || status === undefined) {
        countSkipped(feedId, "malformed");
        continue;
      }
      const at = text(raw["status_last_updated"]) ?? text(raw["last_updated"]);
      states.set(key, at === undefined ? { status } : { status, at });
    }
    accountFor(body);
  }
  return states;
}

/**
 * Whether a feed's `tariffs` role left no payload while what names a tariff
 * for a connector did: the locations, or OCPDB's associations where the feed
 * reads them, without which nothing says what a connector named.
 */
export const tariffsLeftOut = (
  feed: Partial<Pick<ChargingReaderFeed, "endpoints">>,
  payloads: FeedPayloads,
): boolean =>
  (payloads["tariffs"] ?? []).length === 0 &&
  feed.endpoints?.["tariffs"] !== undefined &&
  (feed.endpoints["associations"] === undefined || (payloads["associations"] ?? []).length > 0);

/** The tariff ids of each EVSE across the pages of the associations endpoint. */
function associationsOf(bodies: readonly Buffer[]): Map<string, string[]> {
  const byEvse = new Map<string, string[]>();
  for (const body of bodies) {
    for (const [uid, ids] of ocpdbAssociations(body)) {
      byEvse.set(uid, [...new Set([...(byEvse.get(uid) ?? []), ...ids])]);
    }
    accountFor(body);
  }
  return byEvse;
}

/** The sources of every page by uid. */
function sourcesOf(bodies: readonly Buffer[]): Map<string, OcpdbSource> {
  const byUid = new Map<string, OcpdbSource>();
  for (const body of bodies) {
    for (const [uid, source] of ocpdbSources(body)) byUid.set(uid, source);
    accountFor(body);
  }
  return byUid;
}

/**
 * An OCPI 2.2/2.3 feed: `main` the locations (bare list, `{data}` or
 * `{items}` pages), and optionally `status` live EVSE states by uid,
 * `tariffs`, and OCPDB's `associations` and `sources`. A location or
 * tariff the decoder refuses is skipped under its reason: `no_geometry`
 * without usable coordinates, else `malformed`. A feed with a `sources`
 * endpoint is refused without an answer of it: its sources have licences of
 * their own, which nothing else states.
 */
export function parseOcpi(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const main = payloads["main"] ?? [];
  if (main.length === 0) return emptyParseOutput();
  const associations = payloads["associations"];
  const sources = payloads["sources"];
  if (!sources?.length && feed.endpoints?.["sources"] !== undefined) throw new Error(NO_SOURCES);
  return mapOcpi(
    feed,
    {
      locations: locationsOf(feed.id, main),
      rejected: 0,
      statuses: liveStatesOf(feed.id, payloads),
      tariffs: tariffsOf(feed.id, payloads["tariffs"] ?? []),
      tariffsLeftOut: tariffsLeftOut(feed, payloads),
      ...(associations === undefined || associations.length === 0
        ? {}
        : { associations: associationsOf(associations) }),
      ...(sources === undefined || sources.length === 0 ? {} : { sources: sourcesOf(sources) }),
    },
    ctx,
  );
}
