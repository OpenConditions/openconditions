import {
  readCapturedContributors,
  snapshotContributors,
} from "@openmapx/integration-sdk/attribution";
import { matchesMediaHost } from "@openmapx/integration-sdk/media";
import type { Camera, CameraStatus, CameraType, CameraView } from "@openmapx/integration-sdk/road";
import {
  countryOf,
  credit,
  firstText,
  keyPrefixesOf,
  type LatestReading,
  list,
  newestReading,
  oneOf,
  pointFeature,
  type Rec,
  readingCredits,
  readingFeeds,
  rec,
  splitKey,
  str,
  upstreamCredits,
} from "../features/record.js";
import type { MediaSources } from "../sources.js";

const CAMERA_TYPES: ReadonlySet<string> = new Set<CameraType>([
  "traffic",
  "landscape",
  "city",
  "weather",
  "beach",
  "other",
]);
const CAMERA_STATUSES: ReadonlySet<string> = new Set<CameraStatus>([
  "online",
  "offline",
  "stale",
  "unknown",
]);
const REDISTRIBUTION: ReadonlySet<string> = new Set<NonNullable<CameraView["imageRedistribution"]>>(
  ["allowed", "link_only", "unknown"],
);
export type CameraSources = Pick<MediaSources, "link" | "mediaHosts">;

const NO_SOURCES: CameraSources = {
  link: () => undefined,
  mediaHosts: () => [],
};

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** A link the browser may open: http(s) only. */
function webUrl(value: unknown): string | undefined {
  const url = str(value);
  if (url === undefined || !URL.canParse(url)) return undefined;
  const { protocol } = new URL(url);
  return protocol === "https:" || protocol === "http:" ? url : undefined;
}

/** A free-text direction from a `DirectionRef`: its text, else its compass point. */
function directionOf(value: unknown): string | undefined {
  const direction = rec(value);
  return str(direction.text) ?? str(direction.compass);
}

/** A road from a `RoadRef`: its number, else its name. */
function roadOf(value: unknown): string | undefined {
  const road = rec(value);
  return str(road.ref) ?? firstText(road.name);
}

/**
 * An OpenConditions `camera` record with its readings in effect as a camera.
 * Each `camera_view` component is a view, with the `camera.image` reading
 * about it; a view without a reading reads `unknown` and stale, and one whose
 * reading is past its `validUntil` at `now` is stale. The camera's refresh
 * interval is copied onto every view.
 *
 * Each view carries its own publisher's page and image terms, from its
 * component's details: a canonical camera lists every member's views, and a
 * member's still must link its own publisher (Windy's terms ask that every
 * image link to Windy), not the survivor. A view of the survivor without
 * them takes the camera's, which are the survivor's.
 *
 * Only a republishable still on a reading source's declared host can go
 * through the proxy. The fragment lets it look up the exact view again. An
 * undeclared still is no image; it becomes its view's link when the view has
 * none, so the user can still see it at its publisher, and the camera's link
 * when it is the survivor's and the camera has none. A thumbnail on an
 * undeclared host, or of an undeclared still, is dropped. Keep web links
 * to publishers, but omit players and streams whose requests would bypass
 * the proxy's checks after a withdrawal.
 *
 * Every source `excluded` holds is taken out: its credit, its readings (a
 * fused reading with an excluded contributor too) and the views it
 * published. Null when the record is not a placeable camera, when no view is
 * left, or when its survivor is excluded: the name, type and operator are
 * the survivor's.
 */
export function recordToCamera(
  record: Rec,
  latest: readonly LatestReading[],
  excluded: (sourceId: string) => boolean = () => false,
  sources: CameraSources = NO_SOURCES,
  now: Date = new Date(),
): Camera | null {
  const point = pointFeature(record, "camera", latest, excluded);
  if (!point) return null;
  const { id, location, coordinates, kept, readings, survivor } = point;
  const prefixes = keyPrefixesOf(record, point.all);
  const details = rec(record.details);
  const refreshSec = positive(details.refreshSec);
  const cameraPage = webUrl(details.detailUrl);
  const cameraTerms = oneOf<NonNullable<CameraView["imageRedistribution"]>>(
    REDISTRIBUTION,
    details.imageRedistribution,
  );
  let detailUrl = cameraPage;

  const views: CameraView[] = [];
  for (const component of list(record.components)) {
    const key = str(component.key);
    if (component.kind !== "camera_view" || !key) continue;
    const owner = splitKey(key, prefixes).source ?? survivor.id;
    if (excluded(owner)) continue;
    const viewDetails = rec(component.details);
    const ownView = owner === survivor.id;
    let viewPage = webUrl(viewDetails.detailUrl) ?? (ownView ? cameraPage : undefined);
    const imageRedistribution =
      oneOf<NonNullable<CameraView["imageRedistribution"]>>(
        REDISTRIBUTION,
        viewDetails.imageRedistribution,
      ) ?? (ownView ? cameraTerms : undefined);

    const reading = newestReading(readings, "camera.image", key);
    const value = rec(rec(reading?.result).value);
    const contributors = reading ? readingFeeds(reading) : [];
    const stillUrl = (raw: string | undefined) => {
      if (!raw || imageRedistribution !== "allowed") return;
      const source = contributors.find((feed) => matchesMediaHost(raw, sources.mediaHosts(feed)));
      if (!source) return;
      const url = new URL(raw);
      url.hash = new URLSearchParams({ camera: id, view: key, source }).toString();
      return url.href;
    };

    const still = str(value.imageUrl);
    const imageUrl = stillUrl(still);
    if (still && !imageUrl) {
      viewPage ??= webUrl(still);
      if (ownView) detailUrl ??= webUrl(still);
    }
    const thumbnailUrl = still && !imageUrl ? undefined : stillUrl(str(value.thumbnailUrl));
    const imageAt = str(value.imageAt);
    const until = reading?.validUntil === undefined ? Number.NaN : Date.parse(reading.validUntil);

    const name = firstText(component.name) ?? firstText(viewDetails.name);
    const bearingDeg = viewDetails.bearingDeg;
    const bearing =
      typeof bearingDeg === "number" && bearingDeg >= 0 && bearingDeg < 360
        ? bearingDeg
        : undefined;
    const direction = directionOf(viewDetails.direction);
    const road = roadOf(viewDetails.road);
    const native = readCapturedContributors(
      component.contributors ?? rec(component.provenance).contributors,
    );
    const selectedSources = kept.filter((source) => source.id === owner);
    const viewCredits = snapshotContributors(
      native ??
        snapshotContributors(
          selectedSources.map((source) => credit(source, sources)),
          upstreamCredits(selectedSources, sources),
        ),
      readingCredits(reading),
    );
    views.push({
      key,
      contributors: viewCredits,
      ...(name ? { name } : {}),
      ...(bearing !== undefined ? { bearing } : {}),
      ...(direction ? { direction } : {}),
      ...(road ? { road } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      status: (reading && oneOf<CameraStatus>(CAMERA_STATUSES, value.status)) || "unknown",
      ...(refreshSec !== undefined ? { refreshSec } : {}),
      ...(imageAt ? { imageAt } : {}),
      stale: reading === undefined || (Number.isFinite(until) && until < now.getTime()),
      ...(viewPage ? { detailUrl: viewPage } : {}),
      ...(imageRedistribution ? { imageRedistribution } : {}),
    });
  }
  // A camera is its views: with none left there is nothing to show.
  if (views.length === 0) return null;

  const name = firstText(record.name);
  const country = countryOf(location);
  const operator = rec(record.operator);
  const operatorName = firstText(operator.name);
  const operatorSite = webUrl(operator.website);
  return {
    id,
    name: name ?? "",
    type: oneOf<CameraType>(CAMERA_TYPES, record.type) ?? "other",
    ...(country ? { country } : {}),
    coordinates,
    ...(operatorName
      ? { operator: { name: operatorName, ...(operatorSite ? { website: operatorSite } : {}) } }
      : {}),
    ...(detailUrl ? { detailUrl } : {}),
    views,
    sources: [...new Set(kept.map((s) => s.id))],
    attributions: snapshotContributors(
      kept.map((s) => credit(s, sources)),
      upstreamCredits(kept, sources),
      views.flatMap((view) => view.contributors ?? []),
    ),
  };
}
