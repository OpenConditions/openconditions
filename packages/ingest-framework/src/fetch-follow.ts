import type { Cell } from "./catalog/cells.js";
import type { Env } from "./catalog/credentials.js";
import type { CatalogFeed, FeedEndpoint, FetchFn } from "./catalog/types.js";
import { fetchOne, followedInit, requestInit } from "./fetch-transport.js";
import type { FetchResult } from "./fetch-types.js";
import type { PayloadDigest } from "./payload.js";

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
 * Fetches each URL with the feed's authorization, takes the next URL out of
 * the response and fetches that with `baseFetch`, the guarded fetch that
 * carries no credential, and `nextInit`, which carries none either.
 */
async function fetchFollowing(
  urls: string[],
  follow: NonNullable<FeedEndpoint["follow"]>,
  authorizedFetch: FetchFn,
  baseFetch: FetchFn,
  init: RequestInit | undefined,
  nextInit: RequestInit | undefined,
  redact: (s: string) => string,
): Promise<{ buffers: Buffer[]; urls: string[]; payloads: PayloadDigest[] }> {
  const buffers: Buffer[] = [];
  const targets: string[] = [];
  const payloads: PayloadDigest[] = [];
  for (const url of urls) {
    const page = await fetchOne(url, authorizedFetch, init, undefined, false, redact);
    const target = followTarget(follow, page.buffer, url);
    const followed = await fetchOne(target, baseFetch, nextInit, undefined, false, redact);
    buffers.push(followed.buffer);
    targets.push(target);
    payloads.push(followed.payload);
  }
  return { buffers, urls: targets, payloads };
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
  env: Env,
  cell: Cell | undefined,
  at: number,
  redact: (s: string) => string,
  signal?: AbortSignal,
): Promise<FetchResult> {
  if (pageUrls.length === 0) {
    return { status: "no-endpoint", reason: "missing-configuration", validatedAtNetwork: false };
  }
  const followed = await fetchFollowing(
    pageUrls,
    follow,
    authorizedFetch,
    baseFetch,
    { ...requestInit(feed, role, env, cell, at), signal },
    { ...followedInit(feed, role, env, cell, at), signal },
    redact,
  );
  return {
    status: "fetched",
    accept: () => {},
    ...followed,
    bodyFreshness: "acquired",
    validatedAtNetwork: true,
    partitions: { succeeded: pageUrls.length, failed: 0, total: pageUrls.length },
  };
}
