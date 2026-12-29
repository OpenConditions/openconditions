/**
 * Check the shared JSON examples against the reference implementation.
 * Recompute deterministic Ed25519 signatures so another implementation can
 * compare the signed request and its response byte for byte.
 */
import { createPrivateKey, sign as edSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { schemaVersions } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { describe, expect, it } from "vitest";
import { type ActorDocument, buildActorDocument, parseActorConfig } from "../actor.js";
import { admitFederatedRecord, readInboundEntry } from "../admit.js";
import {
  CapabilityNegotiationError,
  FEDERATION_PROTOCOL_VERSION,
  type NegotiableCapabilities,
  type NegotiatedCapabilities,
  negotiateCapabilities,
} from "../capabilities.js";
import {
  contentDigest,
  InMemoryNonceStore,
  signMessage,
  verifyContentDigest,
  verifyMessage,
} from "../http-signature.js";
import { multibaseFromRawEd25519, rawEd25519FromMultibase } from "../multibase.js";
import { decodeOutboxCursor, encodeOutboxCursor } from "../outbox.js";
import { type PeerRecord, verifyActorAgainstPin } from "../peers.js";
import {
  type RecordStateClass,
  readRecordStatePage,
  readRecordsPage,
  readRecordsRequest,
} from "../record-state.js";

async function vector<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(`./vectors/${name}`, import.meta.url), "utf8")) as T;
}

interface SigningVector {
  protocolVersion: string;
  key: { privateKeyPkcs8Base64: string; publicKeySpkiBase64: string; keyId: string };
  created: number;
  expires: number;
  request: {
    method: string;
    url: string;
    nonce: string;
    signatureBase: string;
    headers: Record<string, string>;
  };
  response: {
    status: number;
    nonce: string;
    body: string;
    signatureBase: string;
    headers: Record<string, string>;
  };
}

const ED25519 = { name: "Ed25519" } as const;

/** The vector's Ed25519 signature over `base`, by node:crypto rather than the signer under test. */
function independentSignature(key: SigningVector["key"], base: string): string {
  const privateKey = createPrivateKey({
    key: Buffer.from(key.privateKeyPkcs8Base64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return `oc=:${edSign(null, Buffer.from(base, "utf8"), privateKey).toString("base64")}:`;
}

describe("the protocol version", () => {
  it("is the one the vectors and the specification describe", async () => {
    expect(FEDERATION_PROTOCOL_VERSION).toBe("0.3");
    for (const name of [
      "negotiation.json",
      "signing.json",
      "page.json",
      "state.json",
      "records.json",
    ]) {
      expect((await vector<{ protocolVersion: string }>(name)).protocolVersion, name).toBe(
        FEDERATION_PROTOCOL_VERSION,
      );
    }
  });
});

describe("actor.json", () => {
  it("binds a distinct instance name to its public URL and pinned key", async () => {
    const { config, pin, actor } = await vector<{
      config: unknown;
      pin: PeerRecord;
      actor: ActorDocument;
    }>("actor.json");
    const {
      key: { keyId },
    } = await vector<SigningVector>("signing.json");
    const key = {
      keyId,
      publicKeyMultibase: keyId,
      publicKeyRaw: rawEd25519FromMultibase(keyId),
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2026-07-01"),
    };
    expect(buildActorDocument(parseActorConfig(config), [key], ["kernel@1.0"])).toEqual(actor);
    expect(verifyActorAgainstPin(actor, pin).ok).toBe(true);
    expect(verifyActorAgainstPin(actor, { ...pin, instanceId: "publisher.example" }).ok).toBe(
      false,
    );
    const { instanceId: _instance, ...legacy } = actor;
    expect(verifyActorAgainstPin(legacy, pin).ok).toBe(true);
  });
});

describe("negotiation.json", () => {
  it("selects only shared capabilities and refuses incompatible peers", async () => {
    type Pair = { name: string; local: NegotiableCapabilities; peer: NegotiableCapabilities };
    const reasons = {
      protocol: /no mutually-supported protocol version/,
      kernel: /no shared kernel major/,
      wireFormat: /no common wire format/,
    };
    const { accepted, refused } = await vector<{
      accepted: (Pair & { expected: NegotiatedCapabilities })[];
      refused: (Pair & { reason: keyof typeof reasons })[];
    }>("negotiation.json");
    expect(accepted.length).toBeGreaterThan(0);
    for (const { name, local, peer, expected } of accepted) {
      expect(negotiateCapabilities(local, peer), name).toEqual(expected);
    }
    expect(new Set(refused.map(({ reason }) => reason))).toEqual(new Set(Object.keys(reasons)));
    for (const { name, local, peer, reason } of refused) {
      const negotiate = () => negotiateCapabilities(local, peer);
      expect(negotiate, name).toThrow(CapabilityNegotiationError);
      expect(negotiate, name).toThrow(reasons[reason]);
    }
  });
});

describe("signing.json", () => {
  it("names the test key by its publicKeyMultibase", async () => {
    const { key } = await vector<SigningVector>("signing.json");
    const raw = Buffer.from(key.publicKeySpkiBase64, "base64").subarray(-32);
    expect(multibaseFromRawEd25519(new Uint8Array(raw))).toBe(key.keyId);
  });

  it("signs the request and the response bound to it exactly as the vector states", async () => {
    const v = await vector<SigningVector>("signing.json");
    const privateKey = await globalThis.crypto.subtle.importKey(
      "pkcs8",
      Buffer.from(v.key.privateKeyPkcs8Base64, "base64") as BufferSource,
      ED25519,
      false,
      ["sign"],
    );
    const common = { keyId: v.key.keyId, privateKey, created: v.created, expires: v.expires };

    const request = await signMessage({
      method: v.request.method,
      url: v.request.url,
      headers: {},
      nonce: v.request.nonce,
      ...common,
    });
    expect(request.headers).toEqual(v.request.headers);
    expect(v.request.headers["Signature"]).toBe(
      independentSignature(v.key, v.request.signatureBase),
    );

    const answered = { method: v.request.method, url: v.request.url, headers: request.headers };
    const response = await signMessage({
      ...answered,
      headers: { "content-type": v.response.headers["content-type"]! },
      body: Buffer.from(v.response.body, "utf8"),
      nonce: v.response.nonce,
      isResponse: true,
      status: v.response.status,
      request: answered,
      ...common,
    });
    expect(response.headers).toEqual(v.response.headers);
    expect(v.response.headers["Signature"]).toBe(
      independentSignature(v.key, v.response.signatureBase),
    );
  });

  it("verifies both within their window, and the response only against its request", async () => {
    const v = await vector<SigningVector>("signing.json");
    const publicKey = await globalThis.crypto.subtle.importKey(
      "spki",
      Buffer.from(v.key.publicKeySpkiBase64, "base64") as BufferSource,
      ED25519,
      false,
      ["verify"],
    );
    const resolvePublicKey = async (keyId: string) => (keyId === v.key.keyId ? publicKey : null);
    const now = v.created + 1;

    expect(
      await verifyMessage({
        method: v.request.method,
        url: v.request.url,
        headers: v.request.headers,
        resolvePublicKey,
        nonceStore: new InMemoryNonceStore(),
        now,
      }),
    ).toEqual({ ok: true, keyId: v.key.keyId });

    const answered = { method: v.request.method, url: v.request.url, headers: v.request.headers };
    const verifyResponse = (request: typeof answered, at = now) =>
      verifyMessage({
        ...request,
        status: v.response.status,
        headers: v.response.headers,
        body: Buffer.from(v.response.body, "utf8"),
        isResponse: true,
        request,
        resolvePublicKey,
        nonceStore: new InMemoryNonceStore(),
        now: at,
      });
    expect(await verifyResponse(answered)).toEqual({ ok: true, keyId: v.key.keyId });
    expect(await verifyResponse({ ...answered, url: `${v.request.url}&kinds=incident` })).toEqual({
      ok: false,
      reason: "bad-signature",
    });
    expect(await verifyResponse(answered, v.expires + 31)).toEqual({
      ok: false,
      reason: "expired",
    });
  });
});

describe("content-digest.json", () => {
  it("states the Content-Digest of each body", async () => {
    const { cases } = await vector<{ cases: { body: string; contentDigest: string }[] }>(
      "content-digest.json",
    );
    for (const { body, contentDigest: digest } of cases) {
      const bytes = Buffer.from(body, "utf8");
      expect(await contentDigest(bytes)).toBe(digest);
      expect(await verifyContentDigest(digest, bytes)).toBe(true);
      expect(await verifyContentDigest(digest, Buffer.from(`${body} `, "utf8"))).toBe(false);
    }
  });
});

describe("multibase.json", () => {
  it("encodes each raw key as its publicKeyMultibase and back", async () => {
    const { cases } = await vector<{
      cases: { publicKeyRawHex: string; publicKeyMultibase: string }[];
    }>("multibase.json");
    for (const { publicKeyRawHex, publicKeyMultibase } of cases) {
      const raw = new Uint8Array(Buffer.from(publicKeyRawHex, "hex"));
      expect(multibaseFromRawEd25519(raw)).toBe(publicKeyMultibase);
      expect(Buffer.from(rawEd25519FromMultibase(publicKeyMultibase)).toString("hex")).toBe(
        publicKeyRawHex,
      );
    }
  });
});

describe("cursors.json", () => {
  it("reads the valid wire forms, refuses the others, and orders by txid then seq", async () => {
    const v = await vector<{
      valid: { wire: string; txid: string; seq: number }[];
      invalid: string[];
      ascending: string[];
    }>("cursors.json");
    for (const { wire, txid, seq } of v.valid) {
      expect(decodeOutboxCursor(wire)).toEqual({ txid, seq });
      expect(encodeOutboxCursor({ txid, seq })).toBe(wire);
    }
    for (const wire of v.invalid) expect(decodeOutboxCursor(wire), wire).toBeNull();
    const order = (a: string, b: string) => {
      const x = decodeOutboxCursor(a)!;
      const y = decodeOutboxCursor(b)!;
      const dt = BigInt(x.txid) - BigInt(y.txid);
      return dt === 0n ? x.seq - y.seq : dt < 0n ? -1 : 1;
    };
    expect([...v.ascending].reverse().sort(order)).toEqual(v.ascending);
  });

  it("accepts one spelling per position, up to the largest xid8", () => {
    expect(decodeOutboxCursor("18446744073709551615.0")).toEqual({
      txid: "18446744073709551615",
      seq: 0,
    });
    expect(decodeOutboxCursor("18446744073709551616.0")).toBeNull();
    expect(decodeOutboxCursor("99999999999999999999.0")).toBeNull();
    expect(decodeOutboxCursor(`${"9".repeat(1000)}.0`)).toBeNull();
    expect(decodeOutboxCursor(`1.${"9".repeat(1000)}`)).toBeNull();
    for (const wire of ["01.2", "1.02", "001.2", "00.0", "0.00"]) {
      expect(decodeOutboxCursor(wire), wire).toBeNull();
    }
    for (const cursor of [
      { txid: "0", seq: 0 },
      { txid: "10", seq: 100 },
      { txid: "18446744073709551615", seq: Number.MAX_SAFE_INTEGER },
    ]) {
      expect(decodeOutboxCursor(encodeOutboxCursor(cursor))).toEqual(cursor);
    }
  });
});

describe("page.json", () => {
  it("is a page whose every entry is read, and whose record is admitted from its publisher", async () => {
    const v = await vector<{
      publisherInstanceId: string;
      page: { highWaterMark: string; epoch: string; orderedItems: unknown[] };
    }>("page.json");
    expect(decodeOutboxCursor(v.page.highWaterMark)).not.toBeNull();
    expect(v.page.epoch.length).toBeGreaterThan(0);
    expect(v.page.epoch.length).toBeLessThanOrEqual(64);
    let admittedChanges = 0;
    const registry = productionRegistry();
    for (const item of v.page.orderedItems) {
      const read = readInboundEntry(item);
      expect(read.ok).toBe(true);
      if (read.ok && (read.entry.operation === "create" || read.entry.operation === "update")) {
        const admitted = admitFederatedRecord(
          registry,
          {
            peerInstanceId: v.publisherInstanceId,
            peerVersions: schemaVersions(registry),
            receivedAt: "2026-01-01T00:30:00.000Z",
          },
          read.entry.record,
        );
        expect(admitted.admitted).toBe(true);
        admittedChanges++;
        // The same record from any other instance is refused: peers send their own only.
        const relayed = admitFederatedRecord(
          registry,
          {
            peerInstanceId: "relay.example",
            peerVersions: schemaVersions(registry),
            receivedAt: "2026-01-01T00:30:00.000Z",
          },
          read.entry.record,
        );
        expect(relayed.admitted).toBe(false);
      }
    }
    expect(admittedChanges).toBeGreaterThan(0);
  });
});

describe("entries.json", () => {
  it("reads each accepted entry as stated, and refuses each other one with its reason", async () => {
    const v = await vector<{
      accepted: { wire: unknown; entry: unknown }[];
      refused: { wire: unknown; result: unknown }[];
    }>("entries.json");
    for (const { wire, entry } of v.accepted) {
      expect(readInboundEntry(wire)).toEqual({ ok: true, entry });
    }
    for (const { wire, result } of v.refused) {
      expect(readInboundEntry(wire)).toEqual(result);
    }
  });
});

describe("state.json", () => {
  it("is a listing a subscriber accepts as the answer to its request", async () => {
    type Request = { class: RecordStateClass; limit: number; after?: string };
    const v = await vector<{
      request: Request;
      refused: { name: string; request: Request }[];
      page: Record<string, unknown>;
    }>("state.json");
    const read = ({ class: cls, after, limit }: Request) =>
      readRecordStatePage(v.page, { cls, after, limit });
    expect(read(v.request)).toEqual({ ok: true, value: v.page });
    expect(v.refused.length).toBeGreaterThanOrEqual(2);
    for (const { name, request } of v.refused) {
      expect(read(request).ok, name).toBe(false);
    }
  });
});

describe("records.json", () => {
  it("answers a request the publisher accepts, with entries a subscriber reads and admits", async () => {
    type Request = { class: RecordStateClass; ids: string[] };
    const v = await vector<{
      publisherInstanceId: string;
      request: Request;
      refused: { name: string; request: Request }[];
      page: { orderedItems: unknown[] } & Record<string, unknown>;
    }>("records.json");
    expect(readRecordsRequest(v.request)).toEqual({
      ok: true,
      value: { cls: v.request.class, ids: v.request.ids },
    });
    expect(readRecordsPage(v.page, { cls: v.request.class, ids: v.request.ids })).toEqual({
      ok: true,
      value: v.page,
    });
    const registry = productionRegistry();
    const operations: string[] = [];
    for (const item of v.page.orderedItems) {
      const read = readInboundEntry(item);
      expect(read.ok).toBe(true);
      if (!read.ok || read.entry.operation === "liveness") continue;
      operations.push(read.entry.operation);
      if (read.entry.operation === "create") {
        const admitted = admitFederatedRecord(
          registry,
          {
            peerInstanceId: v.publisherInstanceId,
            peerVersions: schemaVersions(registry),
            receivedAt: "2026-01-02T00:30:00.000Z",
          },
          read.entry.record,
        );
        expect(admitted.admitted).toBe(true);
      }
    }
    expect(operations).toEqual(["create", "delete"]);
    expect(v.refused.length).toBeGreaterThanOrEqual(2);
    for (const { name, request } of v.refused) {
      const query = { cls: request.class, ids: request.ids };
      expect(readRecordsRequest(request), name).toEqual({ ok: true, value: query });
      expect(readRecordsPage(v.page, query).ok, name).toBe(false);
    }
  });
});
