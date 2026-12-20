import { describe, expect, it } from "vitest";
import {
  type ActorConfig,
  buildActorDocument,
  DELIVERY_MODES,
  FEDERATION_JSON,
  generateInstanceKey,
  parseActorConfig,
  RECORD_FILTER_KEYS,
} from "../index.js";

const NOW = "2026-01-01T00:00:00.000Z";
const VERSIONS = ["kernel@1.0", "situation/incident@1.0"];

function config(overrides: Partial<ActorConfig> = {}): ActorConfig {
  return {
    instanceId: "oc-nl-prod",
    baseUrl: "https://conditions.example.org",
    operator: "Example Mobility Foundation",
    jurisdiction: "NL",
    coverage: { iso3166: ["NL"], bbox: [3.3, 50.7, 7.2, 53.6] },
    license: "ODbL-1.0",
    trustTier: 1,
    capabilities: {
      convergenceBound: 300,
    },
    ...overrides,
  };
}

describe("buildActorDocument", () => {
  it("builds the well-known actor shape with endpoints under /peer", async () => {
    const key = await generateInstanceKey(NOW);
    const doc = buildActorDocument(config(), [key], VERSIONS);
    const actorId = "https://conditions.example.org/.well-known/openconditions/actor.json";
    expect(doc.id).toBe(actorId);
    expect(doc.type).toEqual(["Service", "MobilityCommonsInstance"]);
    expect(doc.operator).toBe("Example Mobility Foundation");
    expect(doc.jurisdiction).toBe("NL");
    expect(doc.outbox).toBe("https://conditions.example.org/peer/outbox");
    expect(doc.inbox).toBe("https://conditions.example.org/peer/inbox");
    expect(doc.subscriptions).toBe("https://conditions.example.org/peer/subscriptions");
    expect(doc.backfill).toBe("https://conditions.example.org/peer/backfill");
    expect(doc.stream).toBe("https://conditions.example.org/peer/stream");
    expect(doc.coverage).toEqual({ iso3166: ["NL"], bbox: [3.3, 50.7, 7.2, 53.6] });
    expect(doc.capabilities.protocolVersion).toBe("0.3");
    expect(doc.license).toBe("ODbL-1.0");
    expect(doc.trustTier).toBe(1);
    expect(doc.trustAnchor).toEqual([]);
  });

  it("advertises exactly the outbox, inbox, subscriptions, backfill and stream endpoints", async () => {
    const key = await generateInstanceKey(NOW);
    const doc = buildActorDocument(config(), [key], VERSIONS);
    const endpoints = Object.entries(doc)
      .filter(([, value]) => typeof value === "string" && value.includes("/peer/"))
      .map(([field]) => field)
      .sort();
    expect(endpoints).toEqual(["backfill", "inbox", "outbox", "stream", "subscriptions"]);
    expect("supportedTypes" in doc).toBe(false);
  });

  it("advertises the schema versions of the running registry", async () => {
    const key = await generateInstanceKey(NOW);
    const doc = buildActorDocument(config(), [key], VERSIONS);
    expect(doc.capabilities.schemaVersions).toEqual(VERSIONS);
  });

  it("advertises what the build does: its wire format, delivery modes and filter keys", async () => {
    const key = await generateInstanceKey(NOW);
    const doc = buildActorDocument(config(), [key], VERSIONS);
    expect(doc.capabilities).toEqual({
      protocolVersion: "0.3",
      convergenceBound: 300,
      schemaVersions: VERSIONS,
      wireFormats: [FEDERATION_JSON],
      deliveryModes: ["pull", "webhook", "sse"],
      subscriptionFilters: [
        "bbox",
        "classes",
        "kinds",
        "domains",
        "properties",
        "privacyClasses",
        "minEvidenceTier",
        "maxAgeSec",
        "sourceLiveness",
      ],
    });
    expect(doc.capabilities.deliveryModes).toEqual([...DELIVERY_MODES]);
    expect(doc.capabilities.subscriptionFilters).toEqual([...RECORD_FILTER_KEYS]);
    expect("maxEventRate" in doc.capabilities).toBe(false);
    expect("mtlsRequired" in doc.capabilities).toBe(false);
  });

  it("serves each active key as a Multikey entry keyed by its multibase", async () => {
    const key = await generateInstanceKey(NOW);
    const doc = buildActorDocument(config(), [key], VERSIONS);
    const actorId = doc.id;
    expect(doc.publicKey).toHaveLength(1);
    expect(doc.publicKey[0]).toEqual({
      id: `${actorId}#${key.keyId}`,
      owner: actorId,
      type: "Multikey",
      publicKeyMultibase: key.publicKeyMultibase,
    });
  });

  it("carries BOTH keys during a rotation overlap", async () => {
    const oldKey = await generateInstanceKey(NOW);
    const newKey = await generateInstanceKey("2026-06-25T00:00:00.000Z");
    const doc = buildActorDocument(config(), [newKey, oldKey], VERSIONS);
    expect(doc.publicKey.map((k) => k.publicKeyMultibase)).toEqual([
      newKey.publicKeyMultibase,
      oldKey.publicKeyMultibase,
    ]);
  });

  it("never leaks private key material (Multikey entries carry exactly four public fields)", async () => {
    const key = await generateInstanceKey(NOW);
    const doc = buildActorDocument(config(), [key], VERSIONS);
    expect(Object.keys(doc.publicKey[0]!).sort()).toEqual([
      "id",
      "owner",
      "publicKeyMultibase",
      "type",
    ]);
    const serialized = JSON.stringify(doc);
    expect(serialized).not.toContain("privateKey");
    expect(serialized).not.toContain("pkcs8");
  });

  it("normalizes a trailing slash on baseUrl", async () => {
    const key = await generateInstanceKey(NOW);
    const doc = buildActorDocument(
      parseActorConfig(config({ baseUrl: "https://conditions.example.org/" })),
      [key],
      VERSIONS,
    );
    expect(doc.id).toBe("https://conditions.example.org/.well-known/openconditions/actor.json");
    expect(doc.outbox).toBe("https://conditions.example.org/peer/outbox");
  });

  it("includes optional fields only when configured", async () => {
    const key = await generateInstanceKey(NOW);
    const bare = buildActorDocument(config(), [key], VERSIONS);
    expect("transparencyReportUrl" in bare).toBe(false);
    expect("policyDocument" in bare).toBe(false);
    const full = buildActorDocument(
      config({
        transparencyReportUrl: "https://conditions.example.org/transparency",
        policyDocument: "https://conditions.example.org/policy",
        trustAnchors: ["z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"],
      }),
      [key],
      VERSIONS,
    );
    expect(full.transparencyReportUrl).toBe("https://conditions.example.org/transparency");
    expect(full.policyDocument).toBe("https://conditions.example.org/policy");
    expect(full.trustAnchor).toEqual(["z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK"]);
  });

  it("refuses to build an actor document with no active keys", () => {
    expect(() => buildActorDocument(config(), [], VERSIONS)).toThrow(TypeError);
  });
});

describe("parseActorConfig", () => {
  it("accepts a valid config as JSON text or as a parsed object", () => {
    const cfg = config();
    expect(parseActorConfig(JSON.stringify(cfg))).toEqual(cfg);
    expect(parseActorConfig(cfg)).toEqual(cfg);
  });

  it("accepts only matching legacy versions and advertises the build", () => {
    const parse = (extra: object) =>
      parseActorConfig({ ...config(), capabilities: { convergenceBound: 300, ...extra } });
    expect(parse({ protocolVersion: "0.3", protocolVersions: ["0.3"] })).toEqual(config());
    expect(() => parse({ protocolVersion: "1.0" })).toThrow(/protocolVersion/);
    expect(() => parse({ protocolVersion: "0.3", protocolVersions: ["0.3", "0.4"] })).toThrow(
      /protocolVersions/,
    );
  });

  it.each([
    "https://u:p@c.example",
    "https://c.example/?x",
    "https://c.example/#f",
    "https://c.example/?",
    "https://c.example/#",
  ])("rejects ambiguous base %s", (baseUrl) => {
    expect(() => parseActorConfig(config({ baseUrl }))).toThrow(/baseUrl/);
  });

  it("rejects malformed JSON, missing fields, and bad values", () => {
    expect(() => parseActorConfig("{not json")).toThrow(TypeError);
    expect(() => parseActorConfig(JSON.stringify({ instanceId: "x" }))).toThrow(TypeError);
    expect(() => parseActorConfig({ ...config(), baseUrl: "ftp://nope" })).toThrow(TypeError);
    expect(() => parseActorConfig({ ...config(), trustTier: 3 })).toThrow(TypeError);
    expect(() =>
      parseActorConfig({ ...config(), capabilities: { protocolVersion: "0.3" } }),
    ).toThrow(TypeError);
  });

  it("refuses configured supportedTypes: the registry's schema versions say what is carried", () => {
    expect(() => parseActorConfig({ ...config(), supportedTypes: ["incident"] })).toThrow(
      /supportedTypes/,
    );
    expect(() => parseActorConfig({ ...config(), supportedTypes: [] })).toThrow(/supportedTypes/);
  });

  it("refuses configured schema versions: the registry advertises them", () => {
    const cfg = config();
    expect(() =>
      parseActorConfig({ ...cfg, capabilities: { ...cfg.capabilities, schemaVersions: ["1"] } }),
    ).toThrow(/capabilities\.schemaVersions/);
  });

  it("refuses what the build advertises, and the fields that are gone", () => {
    const cfg = config();
    const configured = (extra: Record<string, unknown>) =>
      parseActorConfig({ ...cfg, capabilities: { ...cfg.capabilities, ...extra } });
    for (const field of ["wireFormats", "deliveryModes", "subscriptionFilters"]) {
      expect(() => configured({ [field]: [] })).toThrow(
        new RegExp(`capabilities\\.${field} is advertised from the build, not configured`),
      );
    }
    expect(() => configured({ maxEventRate: 10 })).toThrow(
      /capabilities\.maxEventRate is gone: a peer's rate is the budget of the tier/,
    );
    expect(() => configured({ mtlsRequired: true })).toThrow(
      /capabilities\.mtlsRequired is gone: .*per-peer setting/,
    );
  });
});
