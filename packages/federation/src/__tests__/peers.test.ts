import { describe, expect, it } from "vitest";
import type { Selection } from "../contract/selection.js";
import {
  type ActorConfig,
  buildActorDocument,
  generateInstanceKey,
  type InstanceKey,
  loadPeers,
  type PeerRecord,
  verifyActorAgainstPin,
} from "../index.js";
import { withinOffer } from "../publish/grants.js";

const NOW = "2026-01-01T00:00:00.000Z";
const ACTOR_URL = "https://conditions.example.org/.well-known/openconditions/actor.json";

const ACTOR_CONFIG: ActorConfig = {
  instanceId: "oc-nl-prod",
  baseUrl: "https://conditions.example.org",
  operator: "Example Mobility Foundation",
  jurisdiction: "NL",
  coverage: { iso3166: ["NL"] },
  license: "ODbL-1.0",
  trustTier: 1,
  capabilities: {
    convergenceBound: 300,
  },
};

function peer(pinnedKeys: string[], overrides: Partial<PeerRecord> = {}): PeerRecord {
  return {
    instanceId: "oc-nl-prod",
    actorUrl: ACTOR_URL,
    trustTier: 1,
    pinnedKeys,
    ...overrides,
  };
}

describe("loadPeers", () => {
  it("parses a peers.json document (text or parsed) into validated records", async () => {
    const key = await generateInstanceKey(NOW);
    const records = [
      {
        instanceId: "oc-nl-prod",
        actorUrl: ACTOR_URL,
        coverage: { iso3166: ["NL"] },
        trustTier: 1,
        pinnedKeys: [key.publicKeyMultibase],
      },
    ];
    expect(loadPeers(JSON.stringify(records))).toEqual(records);
    expect(loadPeers(records)).toEqual(records);
  });

  it("defaults to no peers on an empty array", () => {
    expect(loadPeers("[]")).toEqual([]);
  });

  it("rejects malformed JSON and non-array documents", () => {
    expect(() => loadPeers("{not json")).toThrow(TypeError);
    expect(() => loadPeers("{}")).toThrow(TypeError);
  });

  it("rejects a peer without a usable bilateral pin", async () => {
    const key = await generateInstanceKey(NOW);
    const valid = peer([key.publicKeyMultibase], { instanceId: "a" });
    expect(() => loadPeers([{ ...valid, pinnedKeys: [] }])).toThrow(TypeError);
    expect(() => loadPeers([{ ...valid, pinnedKeys: undefined }])).toThrow(TypeError);
    expect(() => loadPeers([{ ...valid, pinnedKeys: ["not-a-multikey"] }])).toThrow(TypeError);
  });

  it("rejects a key pinned for two peers: a key is one instance's", async () => {
    const key = await generateInstanceKey(NOW);
    const peer = (instanceId: string) => ({
      instanceId,
      actorUrl: ACTOR_URL,
      trustTier: 1,
      pinnedKeys: [key.publicKeyMultibase],
    });
    expect(() => loadPeers([peer("a"), peer("b")])).toThrow(/is pinned for "a" too/);
  });

  it("rejects bad instanceId, actorUrl, trustTier, and duplicate instanceIds", async () => {
    const key = await generateInstanceKey(NOW);
    const valid = peer([key.publicKeyMultibase], { instanceId: "a" });
    expect(() => loadPeers([{ ...valid, instanceId: "" }])).toThrow(TypeError);
    expect(() => loadPeers([{ ...valid, actorUrl: "ftp://x" }])).toThrow(TypeError);
    expect(() => loadPeers([{ ...valid, trustTier: 5 }])).toThrow(TypeError);
    expect(() => loadPeers([valid, { ...valid }])).toThrow(TypeError);
  });

  it("parses the optional mTLS gate fields and validates their shape", async () => {
    const key = await generateInstanceKey(NOW);
    const valid = peer([key.publicKeyMultibase], { instanceId: "a" });
    const withMtls = { ...valid, mtlsRequired: true, mtlsFingerprints: ["AA:BB"] };
    expect(loadPeers([withMtls])[0]).toMatchObject({
      mtlsRequired: true,
      mtlsFingerprints: ["AA:BB"],
    });
    // Absent → the fields are simply not present (non-mTLS peer).
    expect(loadPeers([valid])[0]!.mtlsRequired).toBeUndefined();
    expect(() => loadPeers([{ ...valid, mtlsRequired: "yes" }])).toThrow(TypeError);
    expect(() => loadPeers([{ ...valid, mtlsFingerprints: "AA:BB" }])).toThrow(TypeError);
    expect(() => loadPeers([{ ...valid, mtlsFingerprints: [""] }])).toThrow(TypeError);
  });

  it("parses what this instance subscribes to, refusing what a peer would not push", async () => {
    const key = await generateInstanceKey(NOW);
    const valid = peer([key.publicKeyMultibase], { instanceId: "a" });
    const subscribe = { filter: { kinds: ["closure"] }, priorityOnly: true };
    expect(loadPeers([{ ...valid, subscribe }])[0]!.subscribe).toEqual(subscribe);
    expect(loadPeers([valid])[0]!.subscribe).toBeUndefined();
    for (const bad of [
      "all",
      { filter: {} },
      { filter: { classes: ["observation"] } },
      { filter: { kinds: ["closure"] }, priorityOnly: "no" },
    ]) {
      expect(() => loadPeers([{ ...valid, subscribe: bad }])).toThrow(TypeError);
    }
  });

  it("parses what this instance reads from a peer, one selection a source", async () => {
    const key = await generateInstanceKey(NOW);
    const valid = peer([key.publicKeyMultibase], { instanceId: "a" });
    const flow = {
      source: "nl-ndw-flow",
      coverage: { observation: "current" },
      properties: ["traffic.speed"],
      area: [4, 52, 5, 53],
    };
    const [loaded] = loadPeers([{ ...valid, receive: [{ ...flow, aliases: ["ndw-flow"] }] }]);
    expect(loaded!.receive).toMatchObject([
      { selection: { source: "nl-ndw-flow", area: [4, 52, 5, 53] }, aliases: ["ndw-flow"] },
    ]);
    expect(loadPeers([valid])[0]!.receive).toBeUndefined();
    for (const bad of [
      flow,
      ["nl-ndw-flow"],
      [{ ...flow, coverage: { observation: "always" } }],
      [{ ...flow, area: [4, 53, 5, 52] }],
      [{ ...flow, polygon: [] }],
      [{ ...flow, aliases: "ndw-flow" }],
    ]) {
      expect(() => loadPeers([{ ...valid, receive: bad }]), JSON.stringify(bad)).toThrow(TypeError);
    }
  });

  it("refuses at start what one request for grants could not carry", async () => {
    const valid = peer([(await generateInstanceKey(NOW)).publicKeyMultibase]);
    const receive = (count: number, kinds?: string[]) =>
      Array.from({ length: count }, (_, i) => ({
        source: `source-${i}`,
        coverage: { situation: "current" },
        ...(kinds === undefined ? {} : { kinds }),
      }));
    expect(loadPeers([{ ...valid, receive: receive(500) }])[0]!.receive).toHaveLength(500);
    expect(() => loadPeers([{ ...valid, receive: receive(501) }])).toThrow(
      /names 501 selections; a peer grants 500/,
    );
    const kinds = Array.from({ length: 200 }, (_, i) => `a_rather_long_kind_${i}`);
    expect(() => loadPeers([{ ...valid, receive: receive(1, kinds) }])).toThrow(
      /a selection takes at most 4096 bytes/,
    );
  });

  it("refuses a source read from two peers, under any of its names", async () => {
    const [a, b] = await Promise.all([generateInstanceKey(NOW), generateInstanceKey(NOW)]);
    const events = (source: string, aliases?: string[]) => ({
      source,
      coverage: { situation: "events" },
      ...(aliases === undefined ? {} : { aliases }),
    });
    const both = (first: object, second: object) =>
      loadPeers([
        { ...peer([a.publicKeyMultibase], { instanceId: "a.example" }), receive: [first] },
        { ...peer([b.publicKeyMultibase], { instanceId: "b.example" }), receive: [second] },
      ]);
    expect(() => both(events("nl-ndw-events"), events("nl-ndw-events"))).toThrow(
      /nl-ndw-events is read from "a\.example" too; a source has one origin/,
    );
    expect(() => both(events("nl-ndw-events", ["ndw"]), events("ndw"))).toThrow(/one origin/);
    // Each instance has its own reports, so several peers may send theirs.
    expect(both(events("crowd"), events("crowd"))).toHaveLength(2);
    // So no source goes by their name, nor they by another's.
    const other = events("nl-ndw-flow");
    for (const reserved of [
      events("nl-ndw-events", ["crowd"]),
      events("nl-ndw-events", ["ndw", "@fused"]),
      events("crowd", ["ndw"]),
      events("@fused-public"),
    ]) {
      expect(() => both(reserved, other), JSON.stringify(reserved)).toThrow(
        /is each instance's own and no other source's name|aliases must be an array of source ids|receive\[0\]\.source/,
      );
    }
  });

  it("asks once for what is named twice, however it is written", async () => {
    const valid = peer([(await generateInstanceKey(NOW)).publicKeyMultibase]);
    const [{ receive = [] } = {}] = loadPeers([
      {
        ...valid,
        receive: [
          { source: "ndw", coverage: { situation: "events" }, kinds: ["incident", "closure"] },
          {
            kinds: ["closure", "incident", "closure"],
            coverage: { situation: "events" },
            source: "ndw",
            aliases: ["nl-ndw"],
          },
        ],
      },
    ]);
    expect(receive).toEqual([
      {
        selection: {
          source: "ndw",
          coverage: { situation: "events" },
          kinds: ["closure", "incident"],
        },
        aliases: ["nl-ndw"],
      },
    ]);
  });

  it("parses whole sources and bounded offers without mixing both for one product", async () => {
    const valid = peer([(await generateInstanceKey(NOW)).publicKeyMultibase]);
    expect(loadPeers([{ ...valid, offer: { sources: ["nl-ndw-flow"] } }])[0]!.offer).toEqual({
      sources: ["nl-ndw-flow"],
    });
    const product = {
      source: "nl-ndw-flow",
      coverage: { observation: "current" },
      properties: ["traffic.speed"],
    };
    const limits = { selections: [product] };
    expect(loadPeers([{ ...valid, offer: limits }])[0]!.offer).toEqual(limits);
    expect(loadPeers([valid])[0]!.offer).toBeUndefined();
    for (const offer of [
      null,
      {},
      { sources: "all" },
      { sources: [""] },
      { sources: [], all: true },
      { sources: ["nl-ndw-flow"], ...limits },
      { selections: [{ ...product, properties: [] }] },
      { selections: [{ ...product, unexpected: 1 }] },
    ]) {
      expect(() => loadPeers([{ ...valid, offer }]), JSON.stringify(offer)).toThrow(TypeError);
    }
  });
});

describe("verifyActorAgainstPin", () => {
  async function actorWith(keys: InstanceKey[]) {
    return buildActorDocument(ACTOR_CONFIG, keys, ["kernel@1.0"]);
  }

  it("accepts an actor whose publicKey[] includes a pinned key", async () => {
    const key = await generateInstanceKey(NOW);
    const actor = await actorWith([key]);
    const result = verifyActorAgainstPin(actor, peer([key.publicKeyMultibase]));
    expect(result).toEqual({ ok: true, matchedKeys: [key.publicKeyMultibase] });
  });

  it("accepts during rotation overlap when only the OLD key is pinned", async () => {
    const oldKey = await generateInstanceKey(NOW);
    const newKey = await generateInstanceKey(NOW);
    const actor = await actorWith([newKey, oldKey]);
    const result = verifyActorAgainstPin(actor, peer([oldKey.publicKeyMultibase]));
    expect(result.ok).toBe(true);
    expect(result.matchedKeys).toEqual([oldKey.publicKeyMultibase]);
  });

  it("rejects a substituted key, including an older key outside the current pin set", async () => {
    const pinned = await generateInstanceKey(NOW);
    const substituted = await generateInstanceKey("2025-01-01T00:00:00.000Z");
    const actor = await actorWith([substituted]);
    const result = verifyActorAgainstPin(actor, peer([pinned.publicKeyMultibase]));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/unpinned/);
    expect(result.matchedKeys).toEqual([]);
  });

  it("rejects an actor document that serves no keys at all", async () => {
    const key = await generateInstanceKey(NOW);
    const actor = await actorWith([key]);
    const stripped = { ...actor, publicKey: [] };
    const result = verifyActorAgainstPin(stripped, peer([key.publicKeyMultibase]));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no public keys/);
  });

  it("rejects an actor whose id is not the pinned actorUrl", async () => {
    const key = await generateInstanceKey(NOW);
    const actor = await actorWith([key]);
    const result = verifyActorAgainstPin(
      actor,
      peer([key.publicKeyMultibase], { actorUrl: "https://evil.example.net/actor.json" }),
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/actorUrl/);
  });

  it("rejects when the peer record itself pins no keys", async () => {
    const key = await generateInstanceKey(NOW);
    const actor = await actorWith([key]);
    const result = verifyActorAgainstPin(actor, peer([]));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/pins no keys/);
  });
});

describe("selection within one publishing offer", () => {
  const product = {
    source: "xx-speed",
    coverage: { observation: "current" },
    properties: ["traffic.speed", "traffic.count"],
    area: [170, -30, -170, 35],
  } satisfies Selection;

  it("checks each side of the antimeridian and every requested property", () => {
    const narrower = { ...product, properties: ["traffic.speed"] };
    expect(withinOffer(narrower, product)).toBe(true);
    expect(withinOffer({ ...narrower, area: [-178, 0, -175, 20] }, product)).toBe(true);
    expect(withinOffer({ ...narrower, area: [178, 0, -165, 20] }, product)).toBe(false);
    expect(withinOffer({ ...narrower, area: [-178, 0, 178, 20] }, product)).toBe(false);
    expect(
      withinOffer({ ...narrower, properties: ["traffic.speed", "traffic.queue"] }, product),
    ).toBe(false);
  });

  it("allows a stronger evidence requirement and current access in place of events", () => {
    const reports = { source: "crowd", coverage: { situation: "events" } } as const;
    expect(withinOffer({ ...reports, minEvidenceTier: "self_reported" }, reports)).toBe(false);
    expect(
      withinOffer(
        { ...reports, coverage: { situation: "current" }, minEvidenceTier: "externally_resolved" },
        reports,
      ),
    ).toBe(true);
  });
});
