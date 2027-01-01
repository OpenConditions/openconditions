import {
  type DomainDescriptor,
  defineDomain,
  type FeedDefinition,
  type SlotDescriptor,
} from "@openconditions/ingest-framework/importer";
import {
  CAMERAS_LAYOUT_FORMATS,
  CAMERAS_MAPPING_FIELDS,
  type CamerasFeedExtension,
  camerasFeedShape,
  readMapping,
} from "./feed-schema.js";

/** What a camera feed publishes: cameras, their views, and each view's current image. */
export const CAMERAS_PRODUCTS = ["cameras"] as const;

/**
 * A format of cameras, read from one `main` payload unless it names its
 * roles. On-demand routing reads what it emits: the camera features, the view
 * components feature reads match too, and the image readings.
 */
function cameras(id: string, family: string, over: Partial<SlotDescriptor> = {}): SlotDescriptor {
  return {
    id,
    family,
    kind: "features",
    products: CAMERAS_PRODUCTS,
    produces: { kinds: ["camera", "camera_view"], properties: ["camera.image"] },
    modes: ["full"],
    roles: { main: { required: true } },
    ...over,
  };
}

const LAYOUTS: ReadonlySet<string> = new Set(CAMERAS_LAYOUT_FORMATS);

/** The mapping field every format reads: what the images' licence allows is the feed's to say. */
const EVERY_FORMAT_READS: ReadonlySet<string> = new Set(["imageRedistribution"]);

/**
 * A feed in a generic layout is read only through its `layout` block and its
 * `cameras` mapping, so both must be written in full; a format with its own
 * parser reads neither, beyond the images' licence, so a mapping or layout
 * there would be silently ignored. The feed shape cannot require a field for
 * some formats only.
 */
function lintFeed(feed: FeedDefinition): string[] {
  const own = feed as FeedDefinition & CamerasFeedExtension;
  const issues: string[] = [];
  if (feed.format === "quebec-cameras") {
    const endpoint = own.endpoints["main"];
    const url = endpoint?.url === undefined ? undefined : new URL(endpoint.url);
    issues.push(
      ...(own.cameras?.imageHosts === undefined && own.cameras?.imageRedistribution === "unknown"
        ? []
        : [
            "Québec inventory must remain metadata-only with unknown image rights and no imageHosts",
          ]),
      ...(url?.searchParams.get("srsname") === "EPSG:4326"
        ? []
        : ["Québec inventory requires explicit EPSG:4326 acquisition"]),
      ...(own.snapshot?.completeness === "complete" &&
      own.snapshot.recordsPath === "features" &&
      own.snapshot.totalCountPath === "numberMatched"
        ? []
        : ["Québec inventory requires whole-collection count agreement"]),
      ...(endpoint?.cadenceSec !== undefined && endpoint.cadenceSec >= 86400
        ? []
        : ["Québec inventory polls at most daily"]),
    );
  }
  if (!LAYOUTS.has(feed.format)) {
    const mappingFields = CAMERAS_MAPPING_FIELDS.filter(
      (key) =>
        !EVERY_FORMAT_READS.has(key) &&
        own.cameras !== undefined &&
        Object.hasOwn(own.cameras, key),
    );
    return [
      ...issues,
      ...(own.layout === undefined ? [] : [`format ${feed.format} reads no layout block`]),
      ...(mappingFields.length === 0
        ? []
        : [`format ${feed.format} reads no cameras mapping: ${mappingFields.join(", ")}`]),
    ];
  }
  if (own.layout === undefined) issues.push(`format ${feed.format} needs a layout block`);
  if (own.cameras === undefined)
    return [...issues, `format ${feed.format} needs a cameras mapping`];
  return [...issues, ...readMapping(own.cameras).issues];
}

/**
 * The cameras domain: traffic, weather and landscape cameras, the views each
 * has, and the image each view shows now. The records are the model's roads
 * kinds; the domain is where their feeds and formats live.
 */
export const camerasDomain: DomainDescriptor = defineDomain({
  id: "cameras",
  products: CAMERAS_PRODUCTS,
  feedShape: camerasFeedShape,
  slots: [
    ...CAMERAS_LAYOUT_FORMATS.map((id) =>
      // A table cut at the end of a row reads as a shorter one.
      cameras(id, "layouts", id === "csv" ? { completeness: { end: "unmarked" } } : undefined),
    ),
    // Per grid cell, webcams tagged on any object, a whole ski area among them.
    cameras("overpass", "cells", { modes: ["cell"], cellReach: 25 }),
    // The station list, each station's details, and every preset's latest
    // image time, which polls on its own between the daily lists.
    cameras("digitraffic", "agencies", {
      modes: ["full", "status"],
      roles: {
        sites: { required: true },
        details: { required: false, beside: true },
        status: { required: false, status: true },
      },
    }),
    cameras("trafikverket", "agencies"),
    cameras("ibi511", "agencies"),
    cameras("tdx", "agencies"),
    // The English list, and the Traditional Chinese one for the names.
    cameras("hk-td", "agencies", {
      roles: { main: { required: true }, names: { required: false, beside: true } },
    }),
    cameras("datex2", "datex2"),
    // Per grid cell, Windy's webcams inside the cell.
    cameras("windy", "cells", { modes: ["cell"] }),
    cameras("tfl", "agencies"),
    cameras("nps", "agencies"),
    cameras("tripcheck", "agencies"),
    cameras("cars-cctv", "agencies"),
    // Metadata only: its images may not be shown.
    cameras("quebec-cameras", "agencies", {
      produces: { kinds: ["camera", "camera_view"], properties: [] },
    }),
  ],
  lintFeed,
});
