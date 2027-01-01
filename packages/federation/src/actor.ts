/**
 * The federation Actor document — the public, self-describing identity an
 * instance serves at `/.well-known/openconditions/actor.json` as plain
 * `application/json` (some field names are borrowed from ActivityStreams, but
 * the document is not an ActivityStreams object). Pure builder: route wiring
 * lives in the federation service. The document carries every instance key
 * valid "now" as a Multikey entry with the previous key's endorsement of it,
 * so peers keep verifying through a rotation overlap and learn the new key
 * from the old.
 * Private key material never appears here by construction.
 *
 * What the instance can do is advertised from the running build, never
 * configured, so a peer acting on it is never misled: the schema versions of
 * its registry, the wire format it serves and the filter keys its outbox
 * accepts.
 */
import { isInstanceId } from "@openconditions/model";
import { FEDERATION_PROTOCOL_VERSION } from "./capabilities.js";
import { isHttpUrl } from "./http-url.js";
import type { KeyEndorsement, PublicInstanceKey } from "./keys.js";
import { RECORD_FILTER_KEYS } from "./record-filter.js";

export interface ActorCoverage {
  iso3166?: string[];
  bbox?: [number, number, number, number];
}

export interface ActorCapabilities {
  protocolVersion: string;
  /** The full set of protocol versions still supported (e.g. during a
   *  dual-support window); when absent, {@link protocolVersion} is the only one.
   *  Used by capability negotiation to pick the highest mutually-supported. */
  protocolVersions?: string[];
  /**
   * Every schema this instance's registry runs, as `<key>@<major>.<minor>`
   * (`kernel@1.0`, `situation/incident@1.2`); advertised from the registry,
   * never configured, so a peer always sees what the running build accepts.
   */
  schemaVersions: string[];
  /** The media types its documents are served in: {@link FEDERATION_JSON}. */
  wireFormats: string[];
  /** The filter keys its outbox accepts. */
  outboxFilters: string[];
}

export interface ActorConfig {
  instanceId: string;
  baseUrl: string;
  operator: string;
  jurisdiction: string;
  transparencyReportUrl?: string;
  coverage: ActorCoverage;
  license: string;
  policyDocument?: string;
  trustTier: 0 | 1 | 2;
  /** publicKeyMultibase values of Tier-2 governance anchor keys. */
  trustAnchors?: string[];
}

/** One served instance key, in W3C Multikey form. */
export interface ActorPublicKey {
  id: string;
  owner: string;
  type: "Multikey";
  publicKeyMultibase: string;
  /** The previous key's signature over this key's id; absent on the first key. */
  endorsement?: KeyEndorsement;
}

export interface ActorDocument {
  /** A name only: it never replaces a pin. */
  instanceId: string;
  id: string;
  type: ["Service", "MobilityCommonsInstance"];
  operator: string;
  jurisdiction: string;
  transparencyReportUrl?: string;
  publicKey: ActorPublicKey[];
  outbox: string;
  /** Under it: products, grants, checks, controls, current and events. */
  pull: string;
  coverage: ActorCoverage;
  capabilities: ActorCapabilities;
  license: string;
  policyDocument?: string;
  trustTier: 0 | 1 | 2;
  trustAnchor: string[];
}

/**
 * Media type of every federation document: the actor and peers documents and
 * the pages of the outbox. They are plain JSON, not ActivityStreams, although
 * some field names are borrowed from it.
 */
export const FEDERATION_JSON = "application/json";

export const ACTOR_WELL_KNOWN_PATH = "/.well-known/openconditions/actor.json";
export const PEERS_WELL_KNOWN_PATH = "/.well-known/openconditions/peers.json";

/** What the running build does, with the schema versions its registry runs. */
export function actorCapabilities(schemaVersions: readonly string[]): ActorCapabilities {
  return {
    protocolVersion: FEDERATION_PROTOCOL_VERSION,
    schemaVersions: [...schemaVersions],
    wireFormats: [FEDERATION_JSON],
    outboxFilters: [...RECORD_FILTER_KEYS],
  };
}

/**
 * Builds the Actor document for the given config, the keys valid now and the
 * schema versions the running registry advertises. Refuses an empty key set:
 * an actor without a verifiable key must never be served (a peer would cache
 * an identity nothing can ever sign for).
 */
export function buildActorDocument(
  cfg: ActorConfig,
  activeKeys: readonly PublicInstanceKey[],
  schemaVersions: readonly string[],
): ActorDocument {
  if (activeKeys.length === 0) {
    throw new TypeError("cannot build an actor document without an active instance key");
  }
  const base = cfg.baseUrl;
  const actorId = `${base}${ACTOR_WELL_KNOWN_PATH}`;
  const doc: ActorDocument = {
    id: actorId,
    instanceId: cfg.instanceId,
    type: ["Service", "MobilityCommonsInstance"],
    operator: cfg.operator,
    jurisdiction: cfg.jurisdiction,
    publicKey: activeKeys.map((key) => ({
      id: `${actorId}#${key.keyId}`,
      owner: actorId,
      type: "Multikey",
      publicKeyMultibase: key.publicKeyMultibase,
      ...(key.endorsement === undefined ? {} : { endorsement: key.endorsement }),
    })),
    outbox: `${base}/peer/outbox`,
    pull: `${base}/peer`,
    coverage: cfg.coverage,
    capabilities: actorCapabilities(schemaVersions),
    license: cfg.license,
    trustTier: cfg.trustTier,
    trustAnchor: cfg.trustAnchors ?? [],
  };
  if (cfg.transparencyReportUrl !== undefined) {
    doc.transparencyReportUrl = cfg.transparencyReportUrl;
  }
  if (cfg.policyDocument !== undefined) {
    doc.policyDocument = cfg.policyDocument;
  }
  return doc;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function fail(field: string, expectation: string): never {
  throw new TypeError(`invalid actor config: ${field} ${expectation}`);
}

/**
 * Parses and validates an operator-supplied ActorConfig (JSON text or an
 * already-parsed value). Throws TypeError naming the first offending field —
 * the federation service fails its boot closed on this.
 */
export function parseActorConfig(source: string | unknown): ActorConfig {
  let value: unknown = source;
  if (typeof source === "string") {
    try {
      value = JSON.parse(source);
    } catch (err) {
      throw new TypeError(`invalid actor config: not valid JSON (${(err as Error).message})`);
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("document", "must be a JSON object");
  }
  const cfg = value as Record<string, unknown>;

  for (const field of ["instanceId", "operator", "jurisdiction", "license"] as const) {
    if (typeof cfg[field] !== "string" || cfg[field].length === 0) {
      fail(field, "must be a non-empty string");
    }
  }
  if (!isInstanceId(cfg["instanceId"] as string)) {
    fail("instanceId", "must be an instance id, a lower-case DNS name");
  }
  if (!isHttpUrl(cfg["baseUrl"])) fail("baseUrl", "must be an http(s) URL");
  const base = new URL(cfg["baseUrl"]);
  if (base.username || base.password || /[?#]/.test(base.href)) {
    fail("baseUrl", "must not contain credentials, a query or a fragment");
  }
  if (cfg["trustTier"] !== 0 && cfg["trustTier"] !== 1 && cfg["trustTier"] !== 2) {
    fail("trustTier", "must be 0, 1, or 2");
  }
  if (cfg["supportedTypes"] !== undefined) {
    fail(
      "supportedTypes",
      "is gone: the registry's schema versions say what this instance carries",
    );
  }

  const coverage = cfg["coverage"];
  if (coverage === null || typeof coverage !== "object" || Array.isArray(coverage)) {
    fail("coverage", "must be an object");
  }
  const cov = coverage as Record<string, unknown>;
  if (cov["iso3166"] !== undefined && !isStringArray(cov["iso3166"])) {
    fail("coverage.iso3166", "must be a string array");
  }
  if (
    cov["bbox"] !== undefined &&
    (!Array.isArray(cov["bbox"]) ||
      cov["bbox"].length !== 4 ||
      !cov["bbox"].every((n) => typeof n === "number" && Number.isFinite(n)))
  ) {
    fail("coverage.bbox", "must be [west, south, east, north] finite numbers");
  }

  if (cfg["capabilities"] !== undefined) {
    fail("capabilities", "are what the build does, not configured");
  }

  for (const field of ["transparencyReportUrl", "policyDocument"] as const) {
    if (cfg[field] !== undefined && !isHttpUrl(cfg[field])) {
      fail(field, "must be an http(s) URL");
    }
  }
  if (cfg["trustAnchors"] !== undefined && !isStringArray(cfg["trustAnchors"])) {
    fail("trustAnchors", "must be a string array of publicKeyMultibase values");
  }

  return {
    ...(cfg as unknown as ActorConfig),
    baseUrl: base.href.replace(/\/+$/, ""),
  };
}
