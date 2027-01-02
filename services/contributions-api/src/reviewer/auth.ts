/**
 * Reviewer authentication — the operator bearer token that gates the post-hoc
 * moderation surface. Reviewers are ACCOUNTABLE OPERATORS, not pseudonymous
 * device keys: they present a shared operator credential, never a reporting
 * grant.
 */
import { bearerOf, tokenFromEnv, tokenVerifier } from "@openconditions/core/server";
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from "fastify";

/** Wrong reviewer tokens one client address may present a minute. */
export const REVIEWER_GUESSES_PER_MINUTE = 10;

/**
 * Resolves the reviewer bearer token from the environment, mirroring the grant
 * secret's fail-closed contract:
 *
 * - `OPENCONDITIONS_REVIEWER_TOKEN` (else the file
 *   `OPENCONDITIONS_REVIEWER_TOKEN_FILE` names) set and non-blank: its trimmed value.
 *   One short enough to guess THROWS, and so does a file that is named but unreadable
 *   or empty.
 * - Unset in production (`NODE_ENV=production`): THROWS — the moderation surface
 *   must not come up with an ephemeral token an operator cannot know.
 * - Unset elsewhere: a random ephemeral token is generated and `warn` is called
 *   loudly (the token dies on restart — an acceptable dev default). The token
 *   VALUE is never logged.
 */
export function resolveReviewerToken(
  env: Record<string, string | undefined>,
  warn: (msg: string) => void,
): string {
  const configured = tokenFromEnv(env, "OPENCONDITIONS_REVIEWER_TOKEN");
  if (configured !== undefined) {
    return configured;
  }
  if (env["NODE_ENV"] === "production") {
    throw new Error(
      "OPENCONDITIONS_REVIEWER_TOKEN is required in production: refusing to start the reviewer surface with an ephemeral token (fail closed)",
    );
  }
  const ephemeral = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString(
    "base64url",
  );
  warn(
    "OPENCONDITIONS_REVIEWER_TOKEN is not set; generated an EPHEMERAL reviewer token — it dies on restart and no operator can know it. Set the env var for anything beyond local development.",
  );
  return ephemeral;
}

/**
 * Build the `requireReviewer` preHandler bound to a resolved operator token. A
 * missing or wrong bearer → 401, or 429 once `mayGuess` refuses its sender
 * another one; a correct bearer always passes through. Attached to every
 * reviewer route.
 */
export function makeRequireReviewer(
  token: string,
  mayGuess: (req: FastifyRequest) => boolean,
): preHandlerHookHandler {
  const isReviewer = tokenVerifier(token);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (isReviewer(bearerOf(req.headers.authorization) ?? "")) return;
    if (!mayGuess(req)) return reply.status(429).send({ error: "too many wrong reviewer tokens" });
    return reply.status(401).send({ error: "reviewer authorization required" });
  };
}
