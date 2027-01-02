import { type CatalogFeed, NO_CREDENTIALS } from "@openconditions/ingest-framework";
import { WorkSuperseded } from "../authority/permit.js";
import { CredentialsUnavailable } from "../credentials/source.js";
import { feedErrorMessage } from "../feed-error.js";
import type { PollAttempt, RunDeps, RunResult } from "./run-types.js";
import { recordAttempt } from "./source-status.js";

/**
 * Runs an admitted poll with the credentials its feed goes by now, the same to
 * its last retry. They are read after the admission, so a revocation is seen
 * here or else ends the poll at its next request, and a replacement serves the
 * next poll. A feed that has nothing to go by sends nothing: its attempt closes
 * saying what it lacks. What the poll throws names none of them. A refresh of its login that
 * was sent outlasts the poll's end, and the poll ends once it is stored.
 */
export async function withCredentials(
  src: CatalogFeed,
  deps: RunDeps,
  attempt: PollAttempt,
  run: (deps: RunDeps) => Promise<RunResult>,
): Promise<RunResult> {
  let { credentials } = deps;
  try {
    credentials ??= (await deps.credentialSource?.of(src)) ?? NO_CREDENTIALS;
  } catch (err) {
    if (!(err instanceof CredentialsUnavailable)) throw err;
    const outcome = "missing_configuration" as const;
    await recordAttempt(attempt, {
      freshnessWindowSec: src.freshnessWindowSec,
      outcome,
      attemptAt: attempt.at,
      networkValidated: false,
      error: err.message,
    });
    return { count: 0, durationMs: 0, outcome, error: err.message };
  }
  // One login's token as well: what an earlier poll remembered of it may be revoked by now.
  const grants =
    src.auth?.kind === "oauth2-authorization-code"
      ? (deps.grantSession?.(attempt.permit) ?? deps.grants?.session())
      : undefined;
  try {
    return await run({ ...deps, credentials, ...(grants ? { grants } : {}) });
  } catch (err) {
    if (err instanceof WorkSuperseded || !(err instanceof Error)) throw err;
    const message = feedErrorMessage(src, err, credentials);
    throw message === err.message ? err : new Error(message);
  } finally {
    await grants?.settled();
  }
}
