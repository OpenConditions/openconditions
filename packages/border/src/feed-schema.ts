import {
  type CatalogFeed,
  feedBaseShape,
  type ReaderFeed,
} from "@openconditions/ingest-framework/importer";

/**
 * Raw per-field shape of a border feed: the base shape alone. Each border
 * format reads its agency's fixed publication, so a feed needs no mapping
 * block.
 */
export const borderFeedShape: typeof feedBaseShape = { ...feedBaseShape };

/** A loaded border feed. */
export type BorderCatalogFeed = CatalogFeed;

/** The same feed as its reader sees it. */
export type BorderReaderFeed = ReaderFeed;
