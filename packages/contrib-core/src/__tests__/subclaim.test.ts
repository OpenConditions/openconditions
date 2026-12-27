import { describe, expect, it } from "vitest";
import {
  canonicalClaimBytes,
  generateReporterKey,
  type SignedSubClaim,
  type SubClaimBody,
  signSubClaim,
  verifySubClaim,
} from "../index.js";
import { P256_ORDER } from "../lowS.js";

function makeBody(overrides: Record<string, unknown> = {}): SubClaimBody {
  return {
    v: 1,
    subject: { class: "situation", id: "oc:situation:example:a46" },
    claimType: "confirm",
    reportedAt: "2026-07-11T12:05:00Z",
    nonce: "0123456789abcdef",
    ...overrides,
  } as SubClaimBody;
}

describe("signSubClaim / verifySubClaim", () => {
  it("round-trips: a signed sub-claim verifies with its embedded pubJwk", async () => {
    const key = await generateReporterKey();
    const sub = await signSubClaim(makeBody(), key);
    expect(sub.alg).toBe("ES256");
    expect(sub.keyId).toBe(key.keyId);
    await expect(verifySubClaim(sub)).resolves.toStrictEqual({ ok: true, keyId: key.keyId });
  });

  it("signs the claim version and refuses a body without it or of another", async () => {
    const key = await generateReporterKey();
    const { v: _v, ...unversioned } = makeBody();
    await expect(signSubClaim(unversioned as unknown as SubClaimBody, key)).rejects.toThrow(
      /subClaim\.v/,
    );
    await expect(signSubClaim(makeBody({ v: 2 }), key)).rejects.toThrow(/subClaim\.v/);
    const sub = await signSubClaim(makeBody(), key);
    const bumped = await verifySubClaim({ ...sub, v: 2 } as unknown as SignedSubClaim);
    expect(bumped.ok).toBe(false);
    expect(bumped.error).toMatch(/subClaim\.v/);
  });

  it("verifies with a knownJwk when pubJwk is absent", async () => {
    const key = await generateReporterKey();
    const sub = await signSubClaim(makeBody({ claimType: "negate" }), key);
    const { pubJwk: _dropped, ...withoutJwk } = sub;
    const result = await verifySubClaim(withoutJwk as SignedSubClaim, key.publicJwk);
    expect(result).toStrictEqual({ ok: true, keyId: key.keyId });
  });

  it("signs ONLY the body: the raw signature verifies over canonical body bytes", async () => {
    const key = await generateReporterKey();
    const body = makeBody({ claimType: "flag", reason: "duplicate of another report" });
    const sub = await signSubClaim(body, key);
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      key.publicJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      Buffer.from(sub.signature, "base64url"),
      canonicalClaimBytes(body),
    );
    // The envelope fields (alg/keyId/pubJwk/signature) are NOT in the signed
    // bytes: the body alone reproduces the signature input.
    expect(ok).toBe(true);
  });

  it("still rejects a mutated keyId via the thumbprint check (outside the signed bytes)", async () => {
    const [key, other] = await Promise.all([generateReporterKey(), generateReporterKey()]);
    const sub = await signSubClaim(makeBody(), key);
    const result = await verifySubClaim({ ...sub, keyId: other.keyId });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/thumbprint/i);
  });

  it("still rejects a mutated alg (outside the signed bytes)", async () => {
    const key = await generateReporterKey();
    const sub = await signSubClaim(makeBody(), key);
    const result = await verifySubClaim({ ...sub, alg: "ES512" as "ES256" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ES256/);
  });

  it("rejects the (r, n - s) malleated twin of a valid sub-claim signature", async () => {
    const key = await generateReporterKey();
    const sub = await signSubClaim(makeBody(), key);
    await expect(verifySubClaim(sub)).resolves.toMatchObject({ ok: true });
    const raw = new Uint8Array(Buffer.from(sub.signature, "base64url"));
    const s = raw.subarray(32).reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
    for (let i = 63, rest = P256_ORDER - s; i >= 32; i--) {
      raw[i] = Number(rest & 0xffn);
      rest >>= 8n;
    }
    const result = await verifySubClaim({
      ...sub,
      signature: Buffer.from(raw).toString("base64url"),
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/non-canonical signature/);
  });

  it("fails on a tampered body field", async () => {
    const key = await generateReporterKey();
    const sub = await signSubClaim(makeBody(), key);
    const result = await verifySubClaim({ ...sub, claimType: "negate" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/signature/i);
  });

  it("rejects lone surrogates as TypeError and preserves the verifier diagnostic", async () => {
    const key = await generateReporterKey();
    const reason = "\udfff";
    await expect(signSubClaim(makeBody({ reason }), key)).rejects.toThrow(TypeError);
    const signed = await signSubClaim(makeBody(), key);
    await expect(verifySubClaim({ ...signed, reason })).resolves.toEqual({
      ok: false,
      error: "Lone surrogate is not allowed",
    });
  });

  it("rejects an invalid claimType", async () => {
    const key = await generateReporterKey();
    await expect(signSubClaim(makeBody({ claimType: "deny" }), key)).rejects.toThrow(/claimType/);
  });

  it("names its subject as a record: a class, an id, and a component only of a feature", async () => {
    const key = await generateReporterKey();
    await expect(signSubClaim(makeBody({ subject: "oc:situation:x:1" }), key)).rejects.toThrow(
      /subject/,
    );
    await expect(
      signSubClaim(makeBody({ subject: { class: "situation", id: "" } }), key),
    ).rejects.toThrow(/subject/);
    await expect(
      signSubClaim(
        makeBody({ subject: { class: "situation", id: "oc:situation:x:1", componentKey: "evse" } }),
        key,
      ),
    ).rejects.toThrow(/componentKey/);
    const component = await signSubClaim(
      makeBody({ subject: { class: "feature", id: "oc:feature:x:1", componentKey: "evse-1" } }),
      key,
    );
    await expect(verifySubClaim(component)).resolves.toMatchObject({ ok: true });
  });

  it("caps reason at 2000 characters", async () => {
    const key = await generateReporterKey();
    await expect(
      signSubClaim(makeBody({ claimType: "flag", reason: "r".repeat(2001) }), key),
    ).rejects.toThrow(/reason/);
    const atLimit = await signSubClaim(
      makeBody({ claimType: "flag", reason: "r".repeat(2000) }),
      key,
    );
    await expect(verifySubClaim(atLimit)).resolves.toMatchObject({ ok: true });
  });

  it("applies the shared nonce and reportedAt rules", async () => {
    const key = await generateReporterKey();
    await expect(signSubClaim(makeBody({ nonce: "short" }), key)).rejects.toThrow(/nonce/);
    await expect(
      signSubClaim(makeBody({ reportedAt: "2026-07-11T12:05:00" }), key),
    ).rejects.toThrow(/reportedAt/);
  });

  it("rejects a body that smuggles envelope fields", async () => {
    const key = await generateReporterKey();
    const smuggled = { ...makeBody(), signature: "fake" } as unknown as SubClaimBody;
    await expect(signSubClaim(smuggled, key)).rejects.toThrow(/envelope/);
  });

  it.each([
    null,
    {},
    { reason: "inherited-data" },
    { marker: "untrusted-data" },
    "not-an-object",
    7,
  ])("rejects an own prototype-named field instead of dropping it (%j)", async (value) => {
    const key = await generateReporterKey();
    const body = makeBody();
    const signed = await signSubClaim(body, key);
    const wire = JSON.parse(
      JSON.stringify(Object.fromEntries([...Object.entries(signed), ["__proto__", value]])),
    ) as SignedSubClaim;
    expect(Object.hasOwn(wire, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(wire)).toBe(Object.prototype);
    await expect(verifySubClaim(signed)).resolves.toMatchObject({ ok: true });
    await expect(verifySubClaim(wire)).resolves.toMatchObject({ ok: false });
    // The same extra field is rejected by the signing contract too.
    const extraBody = Object.fromEntries([...Object.entries(body), ["__proto__", value]]);
    await expect(signSubClaim(extraBody as unknown as SubClaimBody, key)).rejects.toThrow();
    expect(Object.getPrototypeOf(wire)).toBe(Object.prototype);
    expect(Object.hasOwn(Object.prototype, "marker")).toBe(false);
  });

  it.each(["constructor", "prototype", "toString", "extra"])(
    "rejects other unknown own body fields (%s)",
    async (name) => {
      const key = await generateReporterKey();
      const signed = await signSubClaim(makeBody(), key);
      const wire = Object.fromEntries([...Object.entries(signed), [name, { marker: true }]]);
      await expect(verifySubClaim(wire as unknown as SignedSubClaim)).resolves.toMatchObject({
        ok: false,
      });
      expect(Object.getPrototypeOf(wire)).toBe(Object.prototype);
    },
  );

  it("checks body size and structure before decoding the signature", async () => {
    const key = await generateReporterKey();
    const signed = await signSubClaim(makeBody(), key);
    const malformed = {
      ...signed,
      signature: "!",
      geometry: { type: "Point", coordinates: [181, 0] },
    } as SignedSubClaim;
    await expect(verifySubClaim(malformed)).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/geometry/),
    });
    await expect(
      verifySubClaim({ ...malformed, reason: "a".repeat(65536) }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/subClaim body exceeds the 64 KiB/),
    });
  });

  it("accepts an optional geometry and covers it with the signature", async () => {
    const key = await generateReporterKey();
    const body = makeBody({ geometry: { type: "Point", coordinates: [6.08, 50.77] } });
    const sub = await signSubClaim(body, key);
    await expect(verifySubClaim(sub)).resolves.toMatchObject({ ok: true });
    const moved = {
      ...sub,
      geometry: { type: "Point", coordinates: [7.0, 51.0] },
    } as SignedSubClaim;
    const result = await verifySubClaim(moved);
    expect(result.ok).toBe(false);
  });
});
