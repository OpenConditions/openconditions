import { createHash } from "node:crypto";
import type { PayloadDigest } from "@openconditions/importer-contract";

/**
 * Identity of one fetched payload: sha256 of the decoded body (after gunzip),
 * so transport compression never changes it. One per HTTP response: multi-URL,
 * fan-out and paginated feeds produce one digest per response.
 */
export type { PayloadDigest };

/** The identity of `body` as `url`'s response; `url` has its credentials redacted. */
export function digestPayload(url: string, body: Buffer): PayloadDigest {
  return { url, sha256: createHash("sha256").update(body).digest("hex"), bytes: body.length };
}
