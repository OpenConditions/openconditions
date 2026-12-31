import { createHash } from "node:crypto";
import type { ParkingCatalogFeed } from "./feed-schema.js";

/** Receipt binding: requalify after any endpoint, authorization, pacing or retention change. */
export function parkregAcquisitionHash(feed: ParkingCatalogFeed): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        endpoints: feed.endpoints,
        auth: feed.auth,
        requestLimits: feed.requestLimits,
        rawRetention: feed.rawRetention,
      }),
    )
    .digest("hex");
}

function nationalAcquisition(feed: ParkingCatalogFeed): boolean {
  const base =
    "https://parkreg-open.atlas.vegvesen.no/ws/no/vegvesen/veg/parkeringsomraade/parkeringsregisteret/v1/parkeringsomraade?datafelter=";
  if (
    Object.keys(feed.endpoints).sort().join(",") !== "inventory,main" ||
    feed.catalog ||
    feed.auth
  )
    return false;
  const roles: readonly (readonly [string, string])[] = [
    ["main", "alle"],
    ["inventory", "kart"],
  ];
  for (const [role, projection] of roles) {
    const endpoint = feed.endpoints[role];
    if (!endpoint || endpoint.url !== base + projection) return false;
    // Only timing/size limits may accompany the fixed ordinary GET collection.
    if (
      Object.keys(endpoint).some(
        (key) => !["url", "cadenceSec", "timeoutSec", "budget"].includes(key),
      )
    )
      return false;
  }
  return feed.parkreg?.acquisitionSha256 === parkregAcquisitionHash(feed);
}

/**
 * Why the national register's answers may not be read: its load was not
 * qualified, or not with these requests. It compares the feed's own requests,
 * which no reader sees, so the host asks it.
 */
export function parkregRefusal(feed: ParkingCatalogFeed): string | undefined {
  if (feed.parkreg?.qualified !== true) return "parkreg: national load has not been qualified";
  if (!nationalAcquisition(feed)) return "parkreg: national acquisition requires qualification";
  return undefined;
}
