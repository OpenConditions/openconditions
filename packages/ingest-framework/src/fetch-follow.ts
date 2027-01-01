import type { Cell } from "./catalog/cells.js";
import type { CredentialValues } from "./catalog/credentials.js";
import type { CatalogFeed, FeedEndpoint, FetchFn } from "./catalog/types.js";
import type { PayloadDigest } from "./digest.js";
import { fetchOne, followedInit, requestInit } from "./fetch-transport.js";
import type { FetchResult } from "./fetch-types.js";
import { assertProviderMethod, listingInit } from "./provider-policy.js";

/** The string at a dotted JSON path (numeric segments index arrays), or undefined. */
function jsonPathString(buffer: Buffer, path: string): string | undefined {
  let node: unknown;
  try {
    node = JSON.parse(buffer.toString("utf8"));
  } catch {
    return undefined;
  }
  for (const key of path.split(".")) {
    if (node == null || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return typeof node === "string" && node !== "" ? node : undefined;
}

/** The URL a `follow` endpoint's page names, resolved against the page URL. */
function followTarget(
  follow: NonNullable<FeedEndpoint["follow"]>,
  page: Buffer,
  pageUrl: string,
): string {
  let found: string | undefined;
  if (follow.path !== undefined) {
    found = jsonPathString(page, follow.path);
  } else if (follow.pattern !== undefined) {
    // A link in markup spells `&` as `&amp;`.
    found = new RegExp(follow.pattern).exec(page.toString("utf8"))?.[1]?.replaceAll("&amp;", "&");
  }
  if (!found) throw new Error("follow: no URL found");
  try {
    return new URL(found, pageUrl).toString();
  } catch {
    throw new Error("follow: no URL found");
  }
}

/**
 * Executes a `follow` endpoint: fetches the page URLs with authorization,
 * extracts the target download URLs, and fetches them without credentials.
 */
export async function fetchEndpointFollow(
  feed: CatalogFeed,
  role: string,
  follow: NonNullable<FeedEndpoint["follow"]>,
  pageUrls: string[],
  authorizedFetch: FetchFn,
  baseFetch: FetchFn,
  credentials: CredentialValues,
  cell: Cell | undefined,
  at: number,
  redact: (s: string) => string,
  signal?: AbortSignal,
): Promise<FetchResult> {
  if (pageUrls.length === 0) {
    return { status: "no-endpoint", reason: "missing-configuration", validatedAtNetwork: false };
  }
  const pageInit = { ...listingInit(requestInit(feed, role, credentials, cell, at)), signal };
  const targetInit = { ...followedInit(feed, role, credentials, cell, at), signal };
  const buffers: Buffer[] = [];
  const targets: string[] = [];
  const payloads: PayloadDigest[] = [];
  for (const url of pageUrls) {
    const page = await fetchOne(url, authorizedFetch, pageInit, undefined, false, redact);
    const target = followTarget(follow, page.buffer, url);
    assertProviderMethod(target);
    const followed = await fetchOne(target, baseFetch, targetInit, undefined, false, redact);
    buffers.push(followed.buffer);
    targets.push(target);
    payloads.push(followed.payload);
  }
  return {
    status: "fetched",
    accept: () => {},
    buffers,
    urls: targets,
    payloads,
    bodyFreshness: "acquired",
    validatedAtNetwork: true,
    partitions: { succeeded: pageUrls.length, failed: 0, total: pageUrls.length },
  };
}
