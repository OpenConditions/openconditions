import { createHash } from "node:crypto";
import path from "node:path";
import { coreLog } from "@openconditions/core";
import { addressIssue, type ChildFeed, registryResolver } from "@openconditions/ingest-framework";
import { WZDX_REGISTRY, type WzdxListing } from "../auxiliary.js";
import type { SpeedUnit } from "../feed-schema.js";
import { roadChildren } from "./child-schema.js";
import wzdxSnapshot from "./snapshots/wzdx-registry.json" with { type: "json" };

const RESOLVER_ID = "wzdx-registry";

// Many registry entries for keyed feeds carry an unfilled credential placeholder
// in the URL instead of a real key. Requesting those just 401s/403s every cycle
// and can't work without per-agency keys we don't have, so drop them up front
// rather than fan them out. Three shapes occur in the wild:
//   1. a literal "fill me in" token — ?api_key=INSERT-API-KEY-HERE,
//      ?apiKey=[Your-API-Key-Here], or a path segment like /<key>/...
//   2. the same token percent-encoded — ?key=%3ckey%3e  (decodes to <key>)
//   3. an empty credential param — ?api_key= , ?key= , ?apiKey=
// (1) and (2) are caught by matching the URL-*decoded* form against the
// placeholder pattern; (3) by an empty key/token/secret query param.
const PLACEHOLDER_KEY_RE =
  /[<>[\]{}]|INSERT[-_ ]?API|API[-_ ]?KEY[-_ ]?HERE|YOUR[-_ ]?(API[-_ ]?)?KEY|REPLACE[-_ ]?(ME|WITH)|X{5,}/i;

// A credential-bearing query param (name ends in key/token/secret) with an empty
// value: ?api_key= , &key= , ?subscription-key=&foo=… .
const EMPTY_KEY_PARAM_RE = /[?&][\w.-]*(?:key|token|secret)=(?=$|&)/i;

/** decodeURIComponent that never throws on a malformed `%` sequence. */
function decodeUrlSafe(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

/** True when the URL still carries an unfilled API-key placeholder (any of the three shapes above). */
function hasUnfilledKeyPlaceholder(url: string): boolean {
  return PLACEHOLDER_KEY_RE.test(decodeUrlSafe(url)) || EMPTY_KEY_PARAM_RE.test(url);
}

/** What is known of a registry feed no one has reviewed: no licence, only where it was listed. */
const UNVERIFIED = {
  license: "NOASSERTION",
  terms: { note: "WZDx registry metadata (no dataset grant verified)" },
} as const;

/** The licences reviewed for a registry dataset, by its URL. */
const VERIFIED_CHILD_GRANTS: Record<string, Pick<ChildFeed, "license" | "licenseUrl" | "terms">> = {
  "https://ks.carsprogram.org/carsapi_v1/api/wzdx": {
    license: "CC0-1.0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    // The licence is stated in the feed itself, so the feed is the statement read.
    terms: {
      url: "https://ks.carsprogram.org/carsapi_v1/api/wzdx",
      note: "Kansas WZDx road_event_feed_info.license",
      reviewedAt: "2026-09-11",
    },
  },
};

/**
 * The unit a 3.1 feed writes its unitless `reduced_speed_limit` in, by its
 * URL: Québec City signs its limits in km/h, as Canada does.
 */
const V3_SPEED_UNITS: Readonly<Record<string, SpeedUnit>> = {
  "https://quebec.gewi.com/wzdx/pull": "km/h",
};

/**
 * A child with the licence its dataset was reviewed under, approved; or, when
 * none was, `NOASSERTION` with the registry note, discovered only. Applied to
 * the snapshot too, so a grant reviewed later needs no snapshot refresh.
 */
function withChildEvidence(child: ChildFeed): ChildFeed {
  // A grant belongs to the reviewed dataset URL, never to a state label or
  // its position in the registry (several states publish multiple feeds).
  const url = child.endpoints["main"]?.url;
  const grant =
    url !== undefined && Object.hasOwn(VERIFIED_CHILD_GRANTS, url)
      ? VERIFIED_CHILD_GRANTS[url]
      : undefined;
  const speedUnit =
    url !== undefined && Object.hasOwn(V3_SPEED_UNITS, url) ? V3_SPEED_UNITS[url] : undefined;
  const { license: _license, licenseUrl: _licenseUrl, terms: _terms, ...rest } = child;
  return {
    ...rest,
    ...(speedUnit === undefined ? {} : { speedUnit }),
    ...(grant ?? UNVERIFIED),
    selectionState: grant ? "approved" : "discovered",
    snapshot: { completeness: "complete", recordsPath: "features" },
  };
}

/**
 * A child per listed feed, deduped and named by its URL: the registry has no
 * stable key for a dataset, and a hash of the URL keeps its order, a change
 * of a display name and several feeds of one state from swapping ids. A URL
 * that is an unfilled key placeholder is dropped (it can only 401 without a
 * key we don't hold), as is one no definition may have; any other is used as
 * published, a key in it included.
 */
function children(_registry: string, listings: readonly WzdxListing[]): ChildFeed[] {
  const byUrl = new Map<string, ChildFeed>();
  let unfilled = 0;
  let refused = 0;
  for (const { url, name, state, organization } of listings) {
    if (hasUnfilledKeyPlaceholder(url)) {
      unfilled++;
      continue;
    }
    if (addressIssue(url) !== undefined) {
      refused++;
      continue;
    }
    if (byUrl.has(url)) continue;
    const child = withChildEvidence({
      qualifier: createHash("sha256").update(url).digest("hex").slice(0, 16),
      name: `WZDx — ${organization || name || state || "feed"}${state ? ` (${state})` : ""}`,
      endpoints: { main: { url, cadenceSec: 300 } },
      attribution: organization || "WZDx publishers",
      selectionState: "discovered",
    });
    byUrl.set(url, child);
  }
  if (unfilled > 0) {
    coreLog.info(
      `[wzdx] skipped ${unfilled} registry feed(s) with an unfilled API-key placeholder`,
    );
  }
  if (refused > 0)
    coreLog.info(`[wzdx] skipped ${refused} registry feed(s) without a plain address`);
  return roadChildren([...byUrl.values()]);
}

export const wzdxRegistryResolver = registryResolver({
  id: RESOLVER_ID,
  snapshotPath: path.resolve(import.meta.dirname, "snapshots/wzdx-registry.json"),
  snapshot: roadChildren(wzdxSnapshot).map(withChildEvidence),
  operation: WZDX_REGISTRY,
  children,
});
