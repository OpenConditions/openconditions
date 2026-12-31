import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testCatalogue } from "@openconditions/conformance";
import {
  type FeedDefinition,
  type ParseContext,
  type RecordDraft,
  type Region,
  readCatalogDir,
  regionFileSchema,
  toCatalogFeed,
} from "@openconditions/ingest-framework";
import { camerasDomain } from "../../descriptor.js";
import { type CamerasBlock, type CamerasCatalogFeed, camerasFeedShape } from "../../feed-schema.js";

const FEEDS_DIR = join(import.meta.dirname, "..", "..", "..", "..", "..", "feeds");

const { catalogue: camerasCatalogue, catalogFeed: cloneFeed } = testCatalogue(
  FEEDS_DIR,
  camerasDomain,
  readCatalogDir,
  (definition, origin) => toCatalogFeed(definition, origin) as CamerasCatalogFeed,
);

export { camerasCatalogue };

/** A fresh catalogue feed, optionally overriding just the camera settings under test. */
export function catalogFeed(id: string, cameras?: CamerasBlock): CamerasCatalogFeed {
  const feed = cloneFeed(id);
  if (cameras !== undefined) feed.cameras = { ...feed.cameras, ...cameras };
  return feed;
}

/**
 * A camera feed written as a region file would write it, checked against the
 * cameras feed shape and the domain's lint, and derived as the loader derives
 * it: what the parser tests run on before the catalogue carries the feed.
 */
export function cameraFeed(
  region: Region,
  definition: Record<string, unknown>,
): CamerasCatalogFeed {
  const parsed = regionFileSchema(camerasFeedShape).parse({ feeds: [definition] });
  const def = parsed.feeds[0] as FeedDefinition;
  const issues = camerasDomain.lintFeed?.(def) ?? [];
  if (issues.length > 0) throw new Error(`feed lint: ${issues.join("; ")}`);
  return toCatalogFeed(def, {
    domain: "cameras",
    region,
    file: `feeds/cameras/${region}.jsonc`,
    maintainers: [],
  }) as CamerasCatalogFeed;
}

export const fixture = (name: string): Buffer =>
  readFileSync(join(import.meta.dirname, "..", "fixtures", name));

export const parseContext = (fetchedAt: string, cadenceSec = 600): ParseContext => ({
  fetchedAt,
  cadenceSec,
  reference: {},
});

/** The same unmodified XML capture used by the DATEX II decoder tests. */
export const dgtCapture = () =>
  readFileSync(
    new URL("../../../../datex2/src/__tests__/fixtures/es-dgt-cameras.xml", import.meta.url),
  );

export const value = (reading: RecordDraft | undefined) =>
  (reading?.["result"] as { value: Record<string, unknown> } | undefined)?.value;

export const viewDetails = (draft: RecordDraft | undefined) =>
  ((draft?.["components"] ?? []) as { details: Record<string, unknown> }[])[0]?.details;
