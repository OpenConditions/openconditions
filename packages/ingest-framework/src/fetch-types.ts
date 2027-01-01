import type { SlotDescriptor } from "@openconditions/importer-contract";
import type { Cell } from "./catalog/cells.js";
import type { CredentialValues } from "./catalog/credentials.js";
import type { CatalogResolver, InterpretRegistry } from "./catalog/resolvers.js";
import type { PayloadDigest } from "./digest.js";
import type { DispatchGate } from "./egress.js";
import type { ReadIndex } from "./fetch-generation.js";
import type { PlannedContext } from "./fetch-planned.js";
import type { HeldPayload } from "./held.js";
import type { ImpersonationOptions } from "./impersonate.js";
import type { OAuthGrants } from "./oauth-grant.js";
import type { ProviderAccounts } from "./provider-account.js";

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
 * Ordinary conditional fetches keep bodies only for multi-URL endpoints,
 * where a 304 may need to be combined with a changed sibling. A singleton
 * skips parsing on 304, saving tens of MB per large feed. SMN indexes and
 * linked alerts, and the files of a generation, use separate caches with their own keys.
 */
export interface FetchState {
  conditional: Map<
    string,
    {
      etag?: string;
      lastModified?: string;
      body?: HeldPayload;
      payload?: PayloadDigest;
      /** What decoded the answer when it was accepted: an unchanged one says nothing of another's. */
      reader?: string;
    }
  >;
  sourceConfig: Map<string, string>;
  /** Per feed id, the pacing of a feed that declares `requestLimits.perMinute`. */
  pacers: Map<string, Pacer>;
  /**
   * Epoch ms before which a publisher that refused a linked page is not asked
   * again, by feed id and origin: every role and later poll of the feed
   * holds off until then.
   */
  refusedUntil: Map<string, number>;
  /**
   * The files that failed passes of a generation had verified, by URL, with the
   * digest their index listed. Kept apart from `conditional`, which holds only
   * published generations; emptied once a generation is published.
   */
  verifiedFiles?: Map<
    string,
    { md5: string; held: { etag?: string; lastModified?: string; body: HeldPayload } }
  >;
}

export function createFetchState(): FetchState {
  return {
    conditional: new Map(),
    sourceConfig: new Map(),
    pacers: new Map(),
    refusedUntil: new Map(),
  };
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

/** One message of a rolling bulletin as it was retrieved, with what its reader said of it. */
export interface BulletinMessage {
  retrieval: PayloadDigest & { headers: Record<string, string>; changed: boolean };
  body: Buffer;
  /** The publisher's id of it. */
  id: string;
  publishedAt: string;
  /** The latest instant anything in it stays in force, where it names one. */
  expiresAt?: string;
}

/** Acquires a role by its reader's plan, with the fetch and state of the feed it belongs to. */
export type PlannedRole = (
  context: PlannedContext & {
    onHeldOver?: ((responses: readonly ReceivedResponse[]) => Promise<void>) | undefined;
  },
) => Promise<FetchResult>;

/** What a fetch that answered carries besides its status. */
interface FetchedPayloads {
  /** Each of `buffers` as a message of a rolling bulletin, for a role whose messages the host keeps. */
  messages?: BulletinMessage[];
  /** Transport-derived upper bound for Caltrans publication, never source revision authority. */
  publicationExpiresAt?: string;
  /** The payloads to parse. */
  buffers: Buffer[];
  /**
   * Why the answers may not hold every record there is, where something says so
   * or nothing proves that they do: what they lack may still exist.
   */
  incomplete?: string;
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
  /** Those of `failedUrls` the publisher says do not exist, such as the folder of a day without a message yet. */
  absentUrls?: string[];
}

/** What a tolerant set of requests yields: the answers, and how many of how many failed. */
export interface ItemsFetch extends FetchedPayloads {
  failures: number;
  total: number;
}

export type FetchResult =
  | ({
      status: "fetched";
      /**
       * Commits the conditional validators, only after the complete snapshot is
       * published, as an answer `reader` decoded.
       */
      accept: (reader?: string) => void;
      validatedAtNetwork: true;
      partitions: { succeeded: number; failed: 0; total: number };
    } & FetchedPayloads)
  | ({
      status: "partial";
      validatedAtNetwork: false;
      partitions: { succeeded: number; failed: number; total: number };
    } & FetchedPayloads)
  | {
      status: "not-modified";
      validatedAtNetwork: true;
      /**
       * Set when another reader than the asking one decoded the answer, which the
       * caller holds: it stands once the asking one has decoded and accepted it too.
       */
      unread?: { accept: (reader?: string) => void };
    }
  | {
      status: "no-endpoint";
      reason: "missing-configuration";
      validatedAtNetwork: false;
    };

/** One response as received, with its digest. */
export interface ReceivedResponse {
  payload: PayloadDigest;
  body: Buffer;
}

export interface FetchOptions {
  state?: FetchState;
  /** The scheduler's representation digest for this role, including its provider account. */
  requestKey?: string;
  /** Measure this endpoint unconditionally, preserving accepted validators until publication. */
  forceBody?: boolean;
  /** What will decode the answer. Validators of an answer another one decoded serve only where the body is held. */
  reader?: string;
  /** Whether the caller holds the payloads the role was last accepted with, so that an unchanged answer can be decoded again. */
  holdsAnswer?: boolean;
  /**
   * Whether the caller decodes the role from what it holds whenever the answer is
   * unchanged: where it holds nothing, the role is asked for as a whole.
   */
  decodesHeld?: boolean;
  /** Acquires a role whose requests its reader plans; without it such a role is refused. */
  planned?: PlannedRole;
  /** Cancels acquisition, including queue and body waits. */
  signal?: AbortSignal;
  /**
   * Awaited before the pass over a generation or a planned acquisition fails,
   * with the responses it received. A later poll reports none of them as its
   * own, so this is where the poll that received them records and archives them.
   */
  onHeldOver?: (responses: readonly ReceivedResponse[]) => Promise<void>;
  /** The slot of the feed's format, whose facts decide how it is fetched. */
  slot?: SlotDescriptor;
  /** Has the installed importer read the index of a generation. */
  readIndex?: ReadIndex;
  /** The publishers' accounts that outlive the process; without them, a fetch counts for itself. */
  accounts?: ProviderAccounts;
  /** The resolvers a catalogue parent may name: its domain's. */
  resolvers?: readonly CatalogResolver[];
  /** Has the installed importer read the registry of a catalogue parent. */
  interpret?: InterpretRegistry;
  /** What the work goes by; without any, a feed that needs one cannot be fetched. */
  credentials?: CredentialValues;
  /** Where a feed reading an OAuth2 grant takes its access token. */
  grants?: OAuthGrants;
  /** Fill the endpoint's cell placeholders for this cell. A cell read keeps no conditional-GET state. */
  cell?: Cell;
  /** Replaces the impersonating client and DNS lookup (tests). */
  impersonation?: ImpersonationOptions;
  /**
   * The gate of the transports the fetch opens itself, an impersonating client or
   * one with a client certificate; the caller's base fetch carries its own.
   */
  dispatch?: DispatchGate;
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
  /** The role's answers hold changes over a snapshot, so its pages may repeat a record. */
  changes?: boolean;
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
