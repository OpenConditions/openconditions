import { contentHash } from "../content-hash.js";
import { canonicalIdOf, parseRecordId, wellFormed } from "../kernel/identity.js";
import type { Registry, ValidationResult } from "./build.js";

interface SealOptions {
  instanceId: string;
  revision: number;
  recordedAt: string;
  /**
   * The draft's content hash, when the caller has it: sealing adds only
   * derived fields, so it is the sealed record's too, and a writer that
   * compared it with the stored one need not compute it twice.
   */
  contentHash?: string;
}

/**
 * The write seam: validates a parser draft, stamps the derived fields
 * (canonicalId, domain, provenance.instanceId, contentHash) and the storage
 * fields the caller assigns (revision, recordedAt), and validates the result
 * as a stored record.
 */
export function sealRecord(
  registry: Registry,
  draft: unknown,
  opts: SealOptions,
): ValidationResult {
  return sealChecked(registry, registry.validateDraft(draft), opts);
}

/**
 * {@link sealRecord} for the observation drafts of one write, sealing each
 * into the same record: a location or an attribution the drafts share is
 * validated once (`Registry.observationDraftValidator`).
 */
export function observationSealer(
  registry: Registry,
  opts: Omit<SealOptions, "contentHash">,
): (draft: unknown, contentHash?: string) => ValidationResult {
  const validate = registry.observationDraftValidator();
  return (draft, hash) =>
    sealChecked(
      registry,
      validate(draft),
      hash === undefined ? opts : { ...opts, contentHash: hash },
    );
}

function sealChecked(
  registry: Registry,
  checked: ValidationResult,
  opts: SealOptions,
): ValidationResult {
  if (!checked.ok) return checked;
  // Stored as hashed: an unpaired surrogate in source text becomes U+FFFD.
  const rec = wellFormed(checked.value);
  const parts = parseRecordId(rec["id"] as string);
  if (parts === null) {
    throw new Error(`validated record has invalid id "${String(rec["id"])}"`);
  }
  const cls = rec["class"] as "feature" | "situation" | "observation" | "offer";
  const domain =
    cls === "observation"
      ? registry.property(rec["property"] as string)?.domain
      : registry.kind(cls, rec["kind"] as string)?.domain;
  if (domain === undefined) {
    throw new Error(`validated ${cls} record has no registered domain`);
  }
  const provenance = {
    ...(rec["provenance"] as Record<string, unknown>),
    instanceId: opts.instanceId,
  };
  const sealed: Record<string, unknown> = {
    ...rec,
    provenance,
    canonicalId: canonicalIdOf(parts.namespace, parts.localId),
    domain,
    revision: opts.revision,
    recordedAt: opts.recordedAt,
  };
  sealed["contentHash"] = opts.contentHash ?? contentHash(sealed);
  // The draft is valid and sealing adds only derived fields this function
  // computes, so the result is a valid stored record without a second pass
  // (the golden suites check that validating a sealed record changes
  // nothing). A flow poll seals a hundred thousand readings a minute.
  return { ok: true, value: sealed };
}
