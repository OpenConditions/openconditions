# @openconditions/contrib-core

Sign and verify crowd claims in a browser or Node with WebCrypto. For a smaller signing client, use [contrib-client](../contrib-client). The [working example](../../docs/contributions.md#sign-a-report) signs with that client and verifies with this package and the production registry.

## Wire contract

- `SignedReport` wraps a `claim` with `alg: "ES256"`, `keyId`, optional `pubJwk` and `signature`. Sign just the claim. A situation describes a condition and its geometry. An observation names an existing subject, a property and a result, and includes the reporter's position.
- `SignedSubClaim` puts the same envelope fields **alongside** the signed fields. Sign just `SubClaimBody`, which carries `v`, `claimType`, `subject`, `reportedAt`, `nonce` and optional `reason` and `geometry`. The [API](../../services/contributions-api/openapi.json) limits which actions each record class accepts.
- Encode the signed body as UTF-8 after RFC 8785 canonicalization. Use finite numbers, well-formed Unicode and no more than 64 levels of nesting. The canonical body limit is 64 KiB.
- `keyId` is the base64url RFC 7638 SHA-256 thumbprint of the P-256 public JWK. Verification prefers the caller's `knownJwk` and requires any embedded key to match. The server checks the enrolled key.
- Encode the raw 64-byte `r || s` signature as base64url. Use low-S form. Verification requires `0 < r < n` and `0 < s ≤ n/2` for the curve order `n`. Re-signing the same body can produce a different signature.

### Claim version

Both signed bodies require `v: 1` (`CLAIM_VERSION`). A missing or unsupported version returns `400 CLAIM_VERSION_UNSUPPORTED` before signature verification. Change the version when changing the fields or their meaning.

`signReport(registry, claim, key)` and `verifyReport(registry, report, knownJwk?)` validate the claim against the supplied registry, including crowd eligibility and kind-specific details. A browser client can sign without the full registry, so a valid signature alone cannot guarantee acceptance. Signing and verifying votes requires no registry.

### Identity and replay

A claim names no target instance. Each server requires its own enrollment and reporting grant. A situation's local ID derives from the signing key ID and nonce, and the receiving instance supplies the namespace. For readings the server checks the key and nonce in evidence and stores the result against the subject's series. Never deduplicate by signature.

`generateReporterKey()` makes a non-extractable private key. The optional `{extractable: true}` changes key creation only. This package provides no backup or recovery flow. See [retention after key loss](../../docs/crowd-reporting-limitations.md#privacy-posture).

## Evidence

`crowdEvidencePolicy` combines registry lifetimes and thresholds with `EVIDENCE_POLICY_DEFAULTS` for scoring. `evidenceRowsToLedger` prepares stored evidence for [evaluateEvidence](../core/src/evidence.ts). Keep geometry validation (`checkGeometryPlausibility`) separate from the advisory travel check (`isKinematicallyPlausible`). The [reporting limits](../../docs/crowd-reporting-limitations.md) describe what the results mean for clients.
