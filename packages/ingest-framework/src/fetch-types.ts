import type { Cell } from "./catalog/cells.js";
import type { Env } from "./catalog/credentials.js";
import type { CatalogResolver } from "./catalog/resolvers.js";
import type { HeldPayload } from "./held.js";
import type { ImpersonationOptions } from "./impersonate.js";
import type { OAuthGrants } from "./oauth-grant.js";
import type { PayloadDigest } from "./payload.js";

/** When a feed's recent requests started, and the turn the next one waits for. */
export interface Pacer {
  starts: number[];
  turn: Promise<void>;
}

/**
 * Per-endpoint politeness memory: the ETag/Last-Modified of each URL (for
 * conditional GET), keyed `${feed.id}#${role}\0${url}`, and the definition each
 * endpoint was last fetched under. A long-lived scheduler shares one instance
 * across cycles so conditional headers accumulate; tests pass a fresh one.
 *
 * `body` (the last decompressed body, gzipped in memory when large) is
 * retained ONLY for multi-URL endpoints, where a URL that replies 304 must be
 * re-combined with a sibling URL that changed before the feed is re-parsed.
 * Single-URL endpoints skip entirely on 304 (see `fetchEndpoint`), so
 * caching their bodies — often tens of MB each, ~1 GB across the ~30 datex
 * feeds — only bloats off-heap memory and is omitted.
 */
export interface FetchState {
  conditional: Map<
    string,
    { etag?: string; lastModified?: string; body?: HeldPayload; payload?: PayloadDigest }
  >;
  sourceConfig: Map<string, string>;
  /** Per feed id, the pacing of a feed that declares `requestLimits.perMinute`. */
  pacers: Map<string, Pacer>;
  /** One failed reviewed GeoFA generation per source; process-local daily backoff. */
  geofaRetry?: Map<string, { sha256: string; at: number }>;
}

export function createFetchState(): FetchState {
  return { conditional: new Map(), sourceConfig: new Map(), pacers: new Map() };
}

/** A per-item role's latest response for one item, kept between polls. */
export interface KeptItem {
  /** The version the item's listing gave it (a walked item), when it gave one. */
  version?: string;
  /**
   * Whether the item was fetched twice under this version. A version of
   * coarse resolution (a listing's last-modified minute) can stay the same
   * across a write that came after the item was read, so a version is
   * trusted only once it repeats.
   */
  confirmed?: boolean;
  /** Epoch ms of the poll that fetched it. */
  at: number;
  body: HeldPayload;
}

/**
 * The items of a per-item role kept between polls, by URL: those its last
 * fetch named, and only those.
 */
export type KeptItems = ReadonlyMap<string, KeptItem>;

/** What a fetch that answered carries besides its status. */
export interface FetchedPayloads {
  /** SMN original response provenance, committed only with its variant window. */
  smnRetrieval?: (PayloadDigest & { headers: Record<string, string>; changed: boolean })[];
  /** Transport-derived upper bound for Caltrans publication, never source revision authority. */
  publicationExpiresAt?: string;
  /** Every parsed body (including walk dependencies) was acquired in this call; held/304 copies are not acquisition evidence. */
  bodyFreshness: "acquired" | "held";
  /** The payloads to parse. */
  buffers: Buffer[];
  /** The URL each buffer came from, same order. Never logged: it may carry a credential. */
  urls: string[];
  /** One digest per response this call received: the raw-payload identity of each. */
  payloads: PayloadDigest[];
  /**
   * The responses `payloads` digest, same order, when they are not `buffers`
   * one for one: the entries of an unzipped archive, or a per-item role whose
   * kept items stand in for responses not asked again.
   */
  responses?: Buffer[];
  /** A per-item role's items to keep for the next poll, replacing those it was given. */
  kept?: KeptItems;
  /**
   * The URLs of a tolerant fan-out that did not answer, in request order: the
   * caller may stand a held answer of each in. Never logged: they may carry a
   * credential.
   */
  failedUrls?: string[];
}

/** What a tolerant set of requests yields: the answers, and how many of how many failed. */
export interface ItemsFetch extends FetchedPayloads {
  failures: number;
  total: number;
}

export type FetchResult =
  | ({
      status: "fetched";
      /** Commit conditional validators only after the complete snapshot is published. */
      accept: () => void;
      validatedAtNetwork: true;
      partitions: { succeeded: number; failed: 0; total: number };
    } & FetchedPayloads)
  | ({
      status: "partial";
      validatedAtNetwork: false;
      partitions: { succeeded: number; failed: number; total: number };
    } & FetchedPayloads)
  | { status: "not-modified"; validatedAtNetwork: true }
  | {
      status: "no-endpoint";
      reason: "missing-configuration";
      validatedAtNetwork: false;
    };

export interface FetchOptions {
  state?: FetchState;
  /** Cancels acquisition, including queue and body waits. */
  signal?: AbortSignal;
  /** The resolvers a catalogue parent may name: its domain's. */
  resolvers?: readonly CatalogResolver[];
  /** Where credentials are read; defaults to `process.env`. */
  env?: Env;
  /** Where a feed reading an OAuth2 grant takes its access token. */
  grants?: OAuthGrants;
  /** Fill the endpoint's cell placeholders for this cell. A cell read keeps no conditional-GET state. */
  cell?: Cell;
  /** Replaces the impersonating client and DNS lookup (tests). */
  impersonation?: ImpersonationOptions;
  /** The payloads of the role a per-item (`each`) endpoint reads its ids from. */
  eachSource?: readonly Buffer[];
  /** The URL of each `eachSource` payload, same order: where a walk resolves its links. */
  eachSourceUrls?: readonly string[];
  /** The items a per-item endpoint kept at its last fetch. */
  kept?: KeptItems;
  /** Epoch ms of the poll: the instant its date placeholders and kept items are read at. */
  at?: number;
  /**
   * Epoch ms a role of changes (`changesSince`) asks for the changes since.
   * Without it, the role asks for every record, as its snapshot would.
   */
  since?: number;
}

/** A tolerant set of requests as a result: "partial" when any of them failed. */
export function fanoutResult({ failures, total, ...fetched }: ItemsFetch): FetchResult {
  if (failures > 0) {
    return {
      status: "partial",
      ...fetched,
      validatedAtNetwork: false,
      partitions: { succeeded: total - failures, failed: failures, total },
    };
  }
  return {
    status: "fetched",
    accept: () => {},
    ...fetched,
    validatedAtNetwork: true,
    partitions: { succeeded: total, failed: 0, total },
  };
}
