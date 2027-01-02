import {
  countSkipped,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  type RecordDraft,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import type { ParkingStatus } from "@openconditions/model-parking";
import type { ParkingReaderFeed } from "../feed-schema.js";
import {
  instantIn,
  lonLat,
  occupancyDrafts,
  type SiteInput,
  siteDraft,
  siteId,
  statusDraft,
} from "../site.js";
import { bareArray, finite, text } from "./values.js";

/** One car park of the UTMC static feed (Tyne and Wear Open Data Services §5.4). */
interface UtmcStatic {
  systemCodeNumber?: string;
  definitions?: {
    shortDescription?: string | null;
    longDescription?: string | null;
    point?: { latitude?: number | null; longitude?: number | null } | null;
  }[];
  configurations?: { capacity?: number | null }[];
}

/** One car park of the UTMC dynamic feed (§6.4). */
interface UtmcDynamic {
  systemCodeNumber?: string;
  dynamics?: {
    occupancy?: number | null;
    stateDescription?: string | null;
    lastUpdated?: string | null;
  }[];
}

/** A faulty car park's counting equipment says nothing of whether it is open. */
const STATES: Readonly<Record<string, ParkingStatus>> = {
  CLOSED: "closed",
  FAULTY: "unknown",
  SPACES: "spaces_available",
  "ALMOST FULL": "almost_full",
  FULL: "full",
  OPEN: "open",
};

/** Tyne and Wear's time, for a timestamp written without an offset. */
const TIME_ZONE = "Europe/London";

/**
 * The site of a static record, or why it gives none: `malformed` without
 * an id or with a coordinate that is no number in range, `no_geometry` without a
 * definition or a point.
 */
function staticSite(record: UtmcStatic): SiteInput | "malformed" | "no_geometry" {
  const stationId =
    typeof record === "object" && record !== null ? text(record.systemCodeNumber) : undefined;
  if (stationId === undefined) return "malformed";
  const definition = record.definitions?.[0];
  const lat = definition?.point?.latitude;
  const lon = definition?.point?.longitude;
  if (lat === undefined || lat === null || lon === undefined || lon === null) return "no_geometry";
  const point = lonLat(lon, lat);
  if (point === undefined) return "malformed";
  const capacity = record.configurations?.[0]?.capacity;
  const counted = finite(capacity) && capacity > 0 ? capacity : undefined;
  const description = text(definition?.longDescription);
  return {
    stationId,
    point,
    lang: "en",
    name: text(definition?.shortDescription) ?? `Car Park ${stationId}`,
    ...(description === undefined ? {} : { notes: description }),
    ...(counted === undefined ? {} : { capacityTotal: counted }),
  };
}

function readingsOf(
  feed: ParkingReaderFeed,
  site: SiteInput,
  record: UtmcDynamic,
  ctx: ParseContext,
): RecordDraft[] {
  const dynamic = record.dynamics?.[0];
  // A null entry, like no entry, holds no reading.
  if (typeof dynamic !== "object" || dynamic === null) return [];
  // The feed writes its offset without a colon (`+0000`).
  const at = instantIn(TIME_ZONE, dynamic.lastUpdated);
  if (at === undefined && text(dynamic.lastUpdated) !== undefined) {
    recordSkipped(feed.id, "unknown_value");
  }
  const reading = {
    stationId: site.stationId,
    at: at ?? ctx.fetchedAt,
    point: site.point,
  };
  const out: (RecordDraft | undefined)[] = occupancyDrafts(
    feed,
    reading,
    {
      ...(finite(dynamic.occupancy) ? { occupied: dynamic.occupancy } : {}),
      ...(site.capacityTotal === undefined ? {} : { capacity: site.capacityTotal }),
    },
    ctx,
  );
  const state = text(dynamic.stateDescription)?.toUpperCase();
  const status = STATES[state ?? ""];
  if (status !== undefined) out.push(statusDraft(feed, { ...reading, status }, ctx));
  else if (state !== undefined) recordSkipped(feed.id, "unknown_value");
  return out.filter((d): d is RecordDraft => d !== undefined);
}

/**
 * UTMC car parks (NE Travel Data, Tyne and Wear): the `sites` feed gives
 * each car park, its WGS84 point and its capacity; the `status` feed its
 * occupancy and state. Free spaces are the capacity less the occupancy, at
 * least 0. A static record without an id, a definition or a point is
 * counted as skipped, and so is a dynamic record of a car park the `sites`
 * feed lacks: it has no site to place it. A state or time it cannot read is
 * an unknown value, the readings published without it.
 */
export function parseUtmc(
  feed: ParkingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const sites = new Map<string, SiteInput>();
  // Every car park the static feed names, placed or not: a skipped car
  // park's dynamic record is not counted a second time.
  const named = new Set<string>();
  for (const body of payloads["sites"] ?? []) {
    for (const record of bareArray<UtmcStatic>(body, "utmc: sites")) {
      const site = staticSite(record);
      if (typeof site === "string") {
        const id =
          typeof record === "object" && record !== null ? text(record.systemCodeNumber) : undefined;
        if (id !== undefined) named.add(id);
        recordUnread(feed.id, site, id === undefined ? undefined : siteId(feed, id));
        continue;
      }
      named.add(site.stationId);
      if (sites.has(site.stationId)) continue;
      sites.set(site.stationId, site);
      out.features.push(siteDraft(feed, site, ctx.fetchedAt));
    }
  }
  for (const body of payloads["status"] ?? []) {
    for (const record of bareArray<UtmcDynamic>(body, "utmc: status")) {
      if (typeof record !== "object" || record === null) {
        countSkipped(feed.id, "malformed");
        continue;
      }
      // A record without dynamics holds nothing to lose.
      if ((record.dynamics?.length ?? 0) === 0) continue;
      const id = text(record.systemCodeNumber);
      if (id === undefined) {
        countSkipped(feed.id, "malformed");
        continue;
      }
      const site = sites.get(id);
      if (site !== undefined) out.observations.push(...readingsOf(feed, site, record, ctx));
      else if (!named.has(id)) countSkipped(feed.id, "no_geometry");
    }
  }
  return out;
}
