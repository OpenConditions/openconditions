import { createHash, timingSafeEqual } from "node:crypto";
import { strictCredential } from "@openconditions/ingest-framework";

/** The shortest token boot accepts. */
const MIN_TOKEN_LENGTH = 32;

/**
 * The token `key` (else the file `<key>_FILE` names) holds, trimmed;
 * undefined when neither is set. A token file that is set but unreadable or
 * empty fails boot rather than leaving the token unset unnoticed, and so does
 * a token shorter than `MIN_TOKEN_LENGTH`, which could be guessed.
 */
export function tokenFromEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const token = strictCredential(env, key);
  if (!token) return undefined;
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`${key} must be at least ${MIN_TOKEN_LENGTH} characters`);
  }
  return token;
}

const BEARER_SCHEME = /^Bearer(?=\s|$)/i;

/** The token of an `Authorization` header; undefined without one or with another scheme. */
export function bearerOf(header: string | undefined): string | undefined {
  const value = header?.trim() ?? "";
  return BEARER_SCHEME.test(value) ? value.slice("Bearer".length).trim() : undefined;
}

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** Whether a presented token is `token`, compared over fixed-length digests in constant time. */
export function tokenVerifier(token: string): (presented: string) => boolean {
  const expected = digest(token);
  return (presented) => timingSafeEqual(digest(presented), expected);
}
