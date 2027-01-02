import {
  type CatalogFeed,
  feedBaseShape,
  type ReaderFeed,
} from "@openconditions/ingest-framework/importer";

/**
 * Raw per-field shape of a vehicles feed: the base shape alone. Every
 * vehicles format reads a fixed publisher shape, so a feed needs no mapping
 * block.
 */
export const vehiclesFeedShape: typeof feedBaseShape = { ...feedBaseShape };

/** A loaded vehicles feed. */
export type VehiclesCatalogFeed = CatalogFeed;

/** The same feed as its reader sees it. */
export type VehiclesReaderFeed = ReaderFeed;
