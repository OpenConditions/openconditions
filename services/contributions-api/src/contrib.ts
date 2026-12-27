/**
 * Narrow public subpath for the Privacy Pass contribution-admission layer
 * (enrollment, per-epoch quota, blind-signed token issuance, single-use
 * redemption with domain-separated context binding).
 *
 * It re-exports ONLY the token layer — never the Fastify server or the
 * evidence/reviewer surface — so a consumer can reuse the shipped admission
 * crypto without pulling the whole service in. The probe feasibility spike
 * imports these to bind an admitted token to a VDAF report without rebuilding
 * the Privacy Pass exchange.
 */

export * from "./attester/index.js";
export {
  isValidContextPart,
  type PublicContext,
  publicContextString,
  redemptionContext,
  reportEpoch,
} from "./issuer/context.js";
export { type IssueLogger, type IssueResult, issueToken } from "./issuer/issue.js";
export {
  type ActiveIssuerKey,
  assertIssuerKeysOpen,
  DEFAULT_ISSUER_NAME,
  ensureIssuerKeys,
  generateIssuerKey,
  type IssuerPublicKey,
  loadActiveIssuerKeys,
  loadIssuerPublicKeys,
} from "./issuer/keys.js";
export { TokenVerifier, type TokenVerifierOptions } from "./issuer/verify.js";
