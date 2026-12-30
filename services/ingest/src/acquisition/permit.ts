import type { CatalogFeed } from "@openconditions/ingest-framework";

/** Set on a feed only by the acquisition plan, and kept by a copy of the feed. */
const PERMITTED: unique symbol = Symbol.for("openconditions.acquisition-permitted");

/** A feed this instance's operator approved, as the acquisition plan hands it out. */
export type PermittedFeed = CatalogFeed & { readonly [PERMITTED]: true };

/** A feed asked for data without the instance's approval. */
export class AcquisitionRefused extends Error {}

/** Marks a feed as approved. The plan calls it for the instance; a qualification run or test for itself. */
export function permitAcquisition(feed: CatalogFeed): PermittedFeed {
  return { ...feed, [PERMITTED]: true };
}

export function isPermitted(feed: CatalogFeed): feed is PermittedFeed {
  return (feed as Partial<PermittedFeed>)[PERMITTED] === true;
}

/**
 * The last check before a feed's publisher is contacted, at every entry point
 * that does so: nothing has been read, counted or resolved for the feed yet.
 */
export function assertPermitted(feed: CatalogFeed): asserts feed is PermittedFeed {
  if (!isPermitted(feed)) {
    throw new AcquisitionRefused(
      `${feed.id}: not approved for this instance; nothing was requested`,
    );
  }
}
