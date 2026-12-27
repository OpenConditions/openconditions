import { fromBase64Url } from "./base64url.js";
import { assertCanonicalSignature } from "./lowS.js";
import { keyIdFromJwk } from "./thumbprint.js";
import type { SignedReport, SignedSubClaim, VerifyResult } from "./types.js";

/**
 * Shared verification plumbing for reports and sub-claims: envelope checks,
 * verification-key resolution (knownJwk precedence, RFC 7638 keyId binding)
 * and raw-signature decoding. All crypto goes through platform WebCrypto.
 */

export const ECDSA_SIGN_PARAMS = { name: "ECDSA", hash: "SHA-256" } as const;

const ECDSA_IMPORT_PARAMS = { name: "ECDSA", namedCurve: "P-256" } as const;

/**
 * Snapshot the validated P-256 point so the thumbprint and WebCrypto import
 * use the same material. Ignore key_ops, ext, use and alg. Reject private keys.
 *
 * @throws TypeError naming the violated rule.
 */
function publicP256Jwk(jwk: JsonWebKey, label: string): JsonWebKey {
  if (jwk === null || typeof jwk !== "object") {
    throw new TypeError(`${label} must be a JWK object`);
  }
  if ((jwk as { d?: unknown }).d !== undefined) {
    throw new TypeError(`${label} contains private key material ("d"); supply only the public key`);
  }
  const { kty, crv } = jwk;
  if (kty !== "EC" || crv !== "P-256") {
    throw new TypeError(`${label} must be an EC P-256 public JWK`);
  }
  const { x, y } = jwk;
  if (typeof x !== "string" || !x || typeof y !== "string" || !y) {
    throw new TypeError(`${label} is missing the "x"/"y" coordinates`);
  }
  return { kty, crv, x, y };
}

/** Validate enrollment keys with the same checks and WebCrypto import as verification. */
export async function publicVerificationJwk(input: JsonWebKey): Promise<JsonWebKey> {
  const jwk = publicP256Jwk(input, "pubJwk");
  try {
    await importVerifyKey(jwk);
  } catch {
    throw new TypeError("pubJwk must contain a valid P-256 point");
  }
  return jwk;
}

/**
 * Resolve which JWK verifies a signature. A server-cached `knownJwk` always
 * takes precedence over the embedded `pubJwk`; when both are present they
 * must be the same key (same RFC 7638 thumbprint). The envelope `keyId` must
 * equal the resolved key's thumbprint, binding the unsigned envelope to the
 * signed bytes.
 */
async function resolveVerificationJwk(
  keyId: string,
  pubJwk: JsonWebKey | undefined,
  knownJwk: JsonWebKey | undefined,
): Promise<{ jwk: JsonWebKey } | { error: string }> {
  const embedded = pubJwk === undefined ? undefined : publicP256Jwk(pubJwk, "pubJwk");
  const known = knownJwk === undefined ? undefined : publicP256Jwk(knownJwk, "knownJwk");
  const jwk = known ?? embedded;
  if (jwk === undefined) {
    return { error: "no public key: the envelope carries no pubJwk and no known key was supplied" };
  }
  const [thumbprint, embeddedThumbprint] = await Promise.all([
    keyIdFromJwk(jwk),
    known && embedded ? keyIdFromJwk(embedded) : undefined,
  ]);
  if (embeddedThumbprint !== undefined && thumbprint !== embeddedThumbprint) {
    return { error: "embedded pubJwk does not match the known key for this reporter" };
  }
  if (thumbprint !== keyId) {
    return {
      error: `keyId does not match the RFC 7638 thumbprint of the verification key ("${thumbprint}")`,
    };
  }
  return { jwk };
}

/** Import a validated public JWK as a WebCrypto verification key. */
export async function importVerifyKey(jwk: JsonWebKey): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    "jwk",
    { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y },
    ECDSA_IMPORT_PARAMS,
    false,
    ["verify"],
  );
}

/**
 * Decode a base64url ES256 signature to its raw 64-byte r||s form and
 * enforce signature canonicality (low-S).
 *
 * @throws TypeError on malformed base64url, on a DER-encoded signature
 *   (WebCrypto's ECDSA format is raw r||s, never ASN.1), on any other length
 *   mismatch, and on a non-canonical (r, s) pair — r/s out of [1, n-1] or a
 *   high-S twin (see `assertCanonicalSignature`).
 */
export function decodeRawSignature(signature: string): Uint8Array<ArrayBuffer> {
  const bytes = fromBase64Url(signature);
  if (bytes.length !== 64) {
    if (bytes[0] === 0x30) {
      throw new TypeError(
        "signature appears DER-encoded; ES256 signatures must be the raw 64-byte r||s concatenation",
      );
    }
    throw new TypeError(
      `signature must decode to exactly 64 bytes (raw r||s), got ${bytes.length}`,
    );
  }
  assertCanonicalSignature(bytes);
  return bytes;
}

/** Normalize a thrown validation/crypto error into a verify-result message. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function assertEnvelopeHeader(envelope: SignedReport | SignedSubClaim, label: string): void {
  if (envelope === null || typeof envelope !== "object") {
    throw new TypeError(`${label} must be an object`);
  }
  const { alg } = envelope;
  if (alg !== "ES256") {
    throw new TypeError(`alg must be exactly "ES256", got "${String(alg)}"`);
  }
}

/** Check the envelope, then validate the exact body bytes before decoding the signature. */
export async function verifyEnvelope(
  envelope: SignedReport | SignedSubClaim,
  label: "report" | "sub-claim",
  knownJwk: JsonWebKey | undefined,
  bodyBytes: () => Uint8Array<ArrayBuffer>,
): Promise<VerifyResult> {
  try {
    assertEnvelopeHeader(envelope, label);
    const keyId = envelope.keyId;
    const resolved = await resolveVerificationJwk(keyId, envelope.pubJwk, knownJwk);
    if ("error" in resolved) {
      return { ok: false, error: resolved.error };
    }
    const bytes = bodyBytes();
    const signature = decodeRawSignature(envelope.signature);
    const publicKey = await importVerifyKey(resolved.jwk);
    const ok = await globalThis.crypto.subtle.verify(
      ECDSA_SIGN_PARAMS,
      publicKey,
      signature,
      bytes,
    );
    return ok ? { ok: true, keyId } : { ok: false, keyId, error: "signature verification failed" };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}
