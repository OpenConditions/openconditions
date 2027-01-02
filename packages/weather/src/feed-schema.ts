import {
  type CatalogFeed,
  feedBaseShape,
  type ReaderFeed,
} from "@openconditions/ingest-framework/importer";

/**
 * Raw per-field shape of a weather feed: the base shape alone. Every weather
 * format reads a fixed publisher shape, so a feed needs no mapping block.
 */
export const weatherFeedShape: typeof feedBaseShape = { ...feedBaseShape };

/** A loaded weather feed. */
export type WeatherCatalogFeed = CatalogFeed;

/** The same feed as its reader sees it. */
export type WeatherReaderFeed = ReaderFeed;
