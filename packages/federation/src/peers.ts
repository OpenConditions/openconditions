/**
 * The peers registry and the bilateral-pin trust anchor.
 *
 * Bootstrap trust between instances is a bilateral, out-of-band exchange of
 * key fingerprints: each operator pins the other's publicKeyMultibase values
 * in its peers config. Until a TUF-style delegation layer exists, THE PIN IS
 * THE ONLY TRUST ANCHOR — a fetched Actor document is trusted iff it serves
 * at least one pinned key at the pinned actorUrl. A runtime-substituted key,
 * a rolled-back document serving only retired unpinned keys, or a document
 * served from a different actor URL is rejected.
 */
import { CROWD_SOURCE_ID } from "@openconditions/core";
import { isInstanceId } from "@openconditions/model";
import type { ActorCoverage, ActorDocument } from "./actor.js";
import { MAX_SELECTIONS } from "./contract/messages.js";
import { Selection, SourceId, selectionHash } from "./contract/selection.js";
import { isHttpUrl } from "./http-url.js";
import { rawEd25519FromMultibase } from "./multibase.js";
import type { PeerSubscribe } from "./peer-subscribe.js";
import type { PeerOffer } from "./publish/grants.js";
import { isReservedSourceId } from "./receive/authority.js";
import type { WantedSource } from "./receive/grants.js";
import type { RecordFilter } from "./record-filter.js";
import { validateSubscriptionShape } from "./subscriptions.js";

export interface PeerRecord {
  instanceId: string;
  actorUrl: string;
  coverage?: ActorCoverage;
  trustTier: 0 | 1 | 2;
  /** Out-of-band pinned publicKeyMultibase fingerprints — the trust anchor. */
  pinnedKeys: string[];
  /**
   * Optional Tier-1 mTLS gate: when true, a request from this peer must ALSO
   * arrive over a TLS connection with a verified client certificate, on top of
   * the mandatory RFC 9421 signing. Absent → the peer is a non-mTLS peer,
   * unaffected by the gate.
   */
  mtlsRequired?: boolean;
  /**
   * Optional pinned client-certificate fingerprints. When present alongside
   * `mtlsRequired`, the peer's presented client cert must match one of these;
   * absent (or empty) means CA-trust only.
   */
  mtlsFingerprints?: string[];
  /**
   * What this instance asks the peer to push to its inbox, kept subscribed
   * by the federation service ({@link ensurePeerSubscription}). Absent: this
   * instance does not subscribe to the peer. Never served in the public
   * peers document.
   */
  subscribe?: PeerSubscribe;
  /**
   * What this instance reads of the peer: one selection of one source each,
   * with the other ids the source is known by here. Naming a source chooses
   * the peer as its origin when nothing else is. Never served in the public
   * peers document.
   */
  receive?: WantedSource[];
  /**
   * What the peer may have of this instance: every public source when absent,
   * else the sources and narrower selections named. Never in the public peers document.
   */
  offer?: PeerOffer;
}

export interface PinVerification {
  ok: boolean;
  /** Set when ok is false; names what the actor failed. */
  reason?: string;
  /** The pinned multibase keys the actor actually serves. */
  matchedKeys: string[];
}

function fail(index: number, message: string): never {
  throw new TypeError(`invalid peer record at index ${index}: ${message}`);
}

/**
 * Parses the operator's peers config (JSON text from a peers.json file / env
 * var, or an already-parsed value) into validated peer records. Every pinned
 * key must decode as an Ed25519 multikey — a peer record whose pins are
 * unusable is a misconfiguration to fail closed on, not a peer that would
 * silently never verify.
 */
export function loadPeers(source: string | unknown): PeerRecord[] {
  let value: unknown = source;
  if (typeof source === "string") {
    try {
      value = JSON.parse(source);
    } catch (err) {
      throw new TypeError(`invalid peers config: not valid JSON (${(err as Error).message})`);
    }
  }
  if (!Array.isArray(value)) {
    throw new TypeError("invalid peers config: must be a JSON array of peer records");
  }

  const seen = new Set<string>();
  /** Which peer pins each key: a key is one instance's, never two. */
  const pinnedBy = new Map<string, string>();
  /** Which peer each source is read from. */
  const receivedFrom = new Map<string, string>();
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      fail(index, "must be an object");
    }
    const record = entry as Record<string, unknown>;

    const instanceId = record["instanceId"];
    if (typeof instanceId !== "string" || !isInstanceId(instanceId)) {
      fail(index, "instanceId must be an instance id, a lower-case DNS name");
    }
    if (seen.has(instanceId)) fail(index, `duplicate instanceId "${instanceId}"`);
    seen.add(instanceId);

    if (!isHttpUrl(record["actorUrl"])) fail(index, "actorUrl must be an http(s) URL");

    const trustTier = record["trustTier"];
    if (trustTier !== 0 && trustTier !== 1 && trustTier !== 2) {
      fail(index, "trustTier must be 0, 1, or 2");
    }

    const pinnedKeys = record["pinnedKeys"];
    if (!Array.isArray(pinnedKeys) || pinnedKeys.length === 0) {
      fail(index, "pinnedKeys must be a non-empty array (the bilateral pin is the trust anchor)");
    }
    for (const pin of pinnedKeys) {
      if (typeof pin !== "string") fail(index, "pinnedKeys entries must be strings");
      try {
        rawEd25519FromMultibase(pin);
      } catch (err) {
        fail(
          index,
          `pinned key ${JSON.stringify(pin)} is not an Ed25519 multikey: ${(err as Error).message}`,
        );
      }
      const other = pinnedBy.get(pin);
      if (other !== undefined && other !== instanceId) {
        fail(index, `pinned key ${JSON.stringify(pin)} is pinned for "${other}" too`);
      }
      pinnedBy.set(pin, instanceId);
    }

    const result: PeerRecord = {
      instanceId,
      actorUrl: record["actorUrl"] as string,
      trustTier,
      pinnedKeys: pinnedKeys as string[],
    };
    if (record["coverage"] !== undefined) {
      const coverage = record["coverage"];
      if (coverage === null || typeof coverage !== "object" || Array.isArray(coverage)) {
        fail(index, "coverage must be an object");
      }
      result.coverage = coverage as ActorCoverage;
    }
    if (record["mtlsRequired"] !== undefined) {
      if (typeof record["mtlsRequired"] !== "boolean") {
        fail(index, "mtlsRequired must be a boolean");
      }
      result.mtlsRequired = record["mtlsRequired"];
    }
    if (record["mtlsFingerprints"] !== undefined) {
      const fingerprints = record["mtlsFingerprints"];
      if (!Array.isArray(fingerprints)) {
        fail(index, "mtlsFingerprints must be an array of strings");
      }
      for (const fingerprint of fingerprints) {
        if (typeof fingerprint !== "string" || fingerprint.length === 0) {
          fail(index, "mtlsFingerprints entries must be non-empty strings");
        }
      }
      result.mtlsFingerprints = fingerprints as string[];
    }
    if (record["subscribe"] !== undefined) {
      const subscribe = record["subscribe"];
      if (subscribe === null || typeof subscribe !== "object" || Array.isArray(subscribe)) {
        fail(index, "subscribe must be an object");
      }
      const { filter = {}, priorityOnly } = subscribe as Record<string, unknown>;
      if (priorityOnly !== undefined && typeof priorityOnly !== "boolean") {
        fail(index, "subscribe.priorityOnly must be a boolean");
      }
      // What the peer will accept of a pushed subscription.
      try {
        validateSubscriptionShape({
          filter: filter as RecordFilter,
          deliveryMode: "sse",
          inboxUrl: null,
          priorityOnly: priorityOnly ?? false,
        });
      } catch (err) {
        fail(index, `subscribe.filter: ${(err as Error).message}`);
      }
      result.subscribe = {
        filter: filter as RecordFilter,
        ...(priorityOnly === undefined ? {} : { priorityOnly }),
      };
    }
    if (record["receive"] !== undefined) {
      result.receive = parseReceive(record["receive"], (message) => fail(index, message));
      for (const { selection, aliases = [] } of result.receive) {
        const reserved = [...aliases, selection.source].find(isReservedSourceId);
        // The crowd's reports are each instance's own, so any number of peers may send theirs.
        if (reserved === CROWD_SOURCE_ID && aliases.length === 0) continue;
        if (reserved !== undefined) {
          fail(index, `receive: ${reserved} is each instance's own and no other source's name`);
        }
        for (const source of [selection.source, ...aliases]) {
          const other = receivedFrom.get(source);
          if (other !== undefined && other !== instanceId) {
            fail(index, `receive: ${source} is read from "${other}" too; a source has one origin`);
          }
          receivedFrom.set(source, instanceId);
        }
      }
    }
    if (record["offer"] !== undefined) {
      const { sources, selections, ...extra } = (record["offer"] ?? {}) as Record<string, unknown>;
      if (Object.keys(extra).length > 0) {
        fail(index, `offer.${Object.keys(extra)[0]} is not a field`);
      }
      if (sources === undefined && selections === undefined) {
        fail(index, "offer must name sources or selections");
      }
      const parsed = SourceId.array().safeParse(sources === undefined ? [] : sources);
      if (!parsed.success) fail(index, "offer.sources must be an array of source ids");
      const limits = Selection.array()
        .max(MAX_SELECTIONS)
        .safeParse(selections === undefined ? [] : selections);
      if (!limits.success) fail(index, "offer.selections must be an array of valid selections");
      if (limits.data.some((s) => parsed.data.includes(s.source))) {
        fail(index, "offer cannot name a whole source and a selection of it");
      }
      result.offer = {
        ...(sources !== undefined && { sources: parsed.data }),
        ...(selections !== undefined && { selections: limits.data }),
      };
    }
    return result;
  });
}

/** The selections of a `receive` list, each once however it is written, with all its aliases. */
function parseReceive(value: unknown, refuse: (message: string) => never): WantedSource[] {
  if (!Array.isArray(value)) return refuse("receive must be an array of selections");
  if (value.length > MAX_SELECTIONS) {
    return refuse(`receive names ${value.length} selections; a peer grants ${MAX_SELECTIONS}`);
  }
  const wanted = new Map<string, WantedSource>();
  for (const [i, entry] of value.entries()) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return refuse(`receive[${i}] must be an object`);
    }
    const { aliases, ...rest } = entry as Record<string, unknown>;
    const selection = Selection.safeParse(rest);
    if (!selection.success) {
      const [issue] = selection.error.issues;
      return refuse(`receive[${i}].${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}`);
    }
    const named = SourceId.array().safeParse(aliases ?? []);
    if (!named.success) return refuse(`receive[${i}].aliases must be an array of source ids`);
    const hash = selectionHash(selection.data);
    const all = [...new Set([...(wanted.get(hash)?.aliases ?? []), ...named.data])];
    wanted.set(hash, {
      selection: selection.data,
      ...(all.length === 0 ? {} : { aliases: all }),
    });
  }
  return [...wanted.values()];
}

/**
 * Verifies a fetched Actor document against a peer's bilateral pin. The
 * document must be served under the pinned actorUrl (its `id` must match) and
 * its publicKey[] must include at least one pinned multibase key. Anything
 * else — no keys, only unpinned/substituted keys, a rollback to a retired
 * unpinned key — is rejected with a named reason.
 *
 * Trust contract (binding for callers): when `ok` is true, downstream
 * signature verification MUST trust ONLY the returned `matchedKeys`. An actor
 * document may legitimately carry additional UNPINNED keys alongside a pinned
 * one (e.g. mid-rotation, or attacker-appended); those extra keys are NOT
 * trusted and a signature under them must NOT verify.
 *
 * Two residuals the pin alone does NOT close:
 *  (i) the pin proves key LISTING, not POSSESSION — that the peer actually
 *      holds the matched key's private half is proven only by an RFC 9421
 *      message-signature verification, never here;
 *  (ii) a COMPROMISED old key stays accepted until the operator edits it out
 *      of `pinnedKeys` — revocation is a signed `_meta.key_revocation` event
 *      (and, later, TUF registry delegation), not this bilateral pin.
 */
export function verifyActorAgainstPin(actor: ActorDocument, peer: PeerRecord): PinVerification {
  if (peer.pinnedKeys.length === 0) {
    return {
      ok: false,
      reason: `peer record for "${peer.instanceId}" pins no keys; nothing can anchor trust`,
      matchedKeys: [],
    };
  }
  if (actor.id !== peer.actorUrl) {
    return {
      ok: false,
      reason: `actor id "${actor.id}" does not match the pinned actorUrl "${peer.actorUrl}"`,
      matchedKeys: [],
    };
  }
  if (actor.instanceId !== peer.instanceId) {
    return {
      ok: false,
      reason: `actor instanceId "${actor.instanceId}" does not match pinned instanceId "${peer.instanceId}" at ${peer.actorUrl}`,
      matchedKeys: [],
    };
  }
  const served = Array.isArray(actor.publicKey) ? actor.publicKey : [];
  if (served.length === 0) {
    return {
      ok: false,
      reason: `actor document for "${peer.instanceId}" serves no public keys`,
      matchedKeys: [],
    };
  }
  const pins = new Set(peer.pinnedKeys);
  const matchedKeys = served
    .map((key) => key.publicKeyMultibase)
    .filter((multibase) => pins.has(multibase));
  if (matchedKeys.length === 0) {
    return {
      ok: false,
      reason:
        `actor for "${peer.instanceId}" serves only unpinned keys ` +
        `(possible key substitution or rollback); pinned: ${peer.pinnedKeys.join(", ")}`,
      matchedKeys: [],
    };
  }
  return { ok: true, matchedKeys };
}
