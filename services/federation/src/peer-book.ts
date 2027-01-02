/**
 * The peers this instance federates with, as every route and job reads them:
 * the configured peers and those the registry's last verified sync found
 * (`mergePeerRecords`: the operator's record wins, and a peer in both trusts
 * both pin sets), each trusting beside its pins the keys it was seen to
 * rotate to (`federation_peer_key`) while the pin they lead back to stays.
 * A key two peers would claim is trusted for neither: a discovered peer's
 * key another peer pins or is listed with is dropped, as is a learned key two peers learned.
 * Reloaded after each peer upkeep, so a key a peer rotated to is trusted
 * from then on.
 */
import {
  type KeyAnchors,
  loadLearnedKeys,
  mergePeerRecords,
  type PeerRecord,
  trustedKeys,
  withLearnedKeys,
} from "@openconditions/federation";
import type postgres from "postgres";

export class PeerBook {
  readonly #configured: readonly PeerRecord[];
  #discovered: readonly PeerRecord[] = [];
  #targetsExpireAt = Infinity;
  #pinned: readonly PeerRecord[];
  #stored = new Map<string, KeyAnchors>();
  #learned = new Map<string, KeyAnchors>();
  #peers: readonly PeerRecord[];

  constructor(configured: readonly PeerRecord[]) {
    this.#configured = configured;
    this.#pinned = configured;
    this.#peers = configured;
  }

  /** A book of `configured`, with the keys learned so far. */
  static async load(sql: postgres.Sql, configured: readonly PeerRecord[]): Promise<PeerBook> {
    const book = new PeerBook(configured);
    await book.reload(sql);
    return book;
  }

  /** Reads the learned keys again. */
  async reload(sql: postgres.Sql): Promise<void> {
    this.#stored = await loadLearnedKeys(sql);
    this.#compose();
  }

  /**
   * Takes the peers a verified registry sync found, `self` (this instance's
   * own entry) left out. A peer only the registry names is served the public
   * tier, whatever tier its entry states: a wider window is the operator's
   * to grant, by configuring the peer.
   */
  discover(discovered: readonly PeerRecord[], self: string, targetsExpires?: string): void {
    this.#targetsExpireAt = targetsExpires === undefined ? Infinity : Date.parse(targetsExpires);
    const pinnedBy = new Map<string, string>();
    for (const peer of this.#configured) {
      for (const pin of peer.pinnedKeys) pinnedBy.set(pin, peer.instanceId);
    }
    const claims = new Map<string, Set<string>>();
    for (const peer of discovered) {
      for (const key of peer.pinnedKeys) {
        claims.set(key, (claims.get(key) ?? new Set()).add(peer.instanceId));
      }
    }
    this.#discovered = discovered
      .filter((peer) => peer.instanceId !== self)
      .map((peer) => ({
        ...peer,
        trustTier: 0 as const,
        pinnedKeys: peer.pinnedKeys.filter(
          (key) =>
            pinnedBy.get(key) === peer.instanceId ||
            (!pinnedBy.has(key) && claims.get(key)?.size === 1),
        ),
      }))
      .filter((peer) => peer.pinnedKeys.length > 0);
    this.#compose();
  }

  // A verified list can expire between syncs or while a sync is in flight.
  // Recompose on the first read at expiry so learned keys lose their anchors too.
  #expireRegistry(): void {
    if (Date.now() < this.#targetsExpireAt) return;
    this.#targetsExpireAt = Infinity;
    this.#discovered = [];
    this.#compose();
  }

  #compose(): void {
    this.#pinned = mergePeerRecords([...this.#configured], [...this.#discovered]);
    const trusted = new Map(
      this.#pinned.map((peer) => [
        peer.instanceId,
        trustedKeys(peer, this.#stored.get(peer.instanceId)),
      ]),
    );
    const claims = new Map<string, number>();
    for (const keys of trusted.values()) {
      for (const keyId of keys.keys()) claims.set(keyId, (claims.get(keyId) ?? 0) + 1);
    }
    this.#learned = new Map(
      this.#pinned.map((peer) => {
        const learned = [...(trusted.get(peer.instanceId) ?? [])].filter(
          ([keyId]) => !peer.pinnedKeys.includes(keyId) && claims.get(keyId) === 1,
        );
        return [peer.instanceId, new Map(learned)];
      }),
    );
    this.#peers = this.#pinned.map((peer) =>
      withLearnedKeys(peer, this.#learned.get(peer.instanceId)),
    );
  }

  /**
   * A job can hold a peer across many network awaits. Keep its destination
   * fixed, but check the current pins when each answer arrives. Upkeep needs
   * only the anchors, while pull also trusts keys learned from those anchors.
   */
  *forExchange(view: "pinned" | "all"): Iterable<PeerRecord> {
    const snapshot = this[view]();
    for (const peer of snapshot) {
      const currentKeys = () => {
        const current = this[view]();
        if (current === snapshot) return peer.pinnedKeys;
        return (
          current.find((p) => p.instanceId === peer.instanceId && p.actorUrl === peer.actorUrl)
            ?.pinnedKeys ?? []
        );
      };
      if (currentKeys().length === 0) continue;
      yield {
        ...peer,
        get pinnedKeys() {
          return currentKeys();
        },
      };
    }
  }

  /** Every peer, trusting its pins and learned keys. */
  all(): readonly PeerRecord[] {
    this.#expireRegistry();
    return this.#peers;
  }

  find(instanceId: string): PeerRecord | undefined {
    return this.all().find((peer) => peer.instanceId === instanceId);
  }

  /** Every peer as pinned, by the operator or the registry: its pins alone. */
  pinned(): readonly PeerRecord[] {
    this.#expireRegistry();
    return this.#pinned;
  }

  /** The peers the registry's last verified sync found. */
  discovered(): readonly PeerRecord[] {
    this.#expireRegistry();
    return this.#discovered;
  }

  /** The keys learned of a peer that are trusted, with their anchors. */
  learned(instanceId: string): KeyAnchors {
    this.#expireRegistry();
    return this.#learned.get(instanceId) ?? new Map();
  }
}
