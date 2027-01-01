import {
  type CatalogFeed,
  type CredentialValues,
  feedSecretValues,
  redactSecrets,
  redactUrl,
} from "@openconditions/ingest-framework";

/** Only a scrubbed message crosses a feed's logging/status boundary, never its stack or cause. */
export function feedErrorMessage(
  feed: CatalogFeed,
  error: unknown,
  credentials: CredentialValues,
): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubFeedMessage(message, feedSecretValues(feed, credentials));
}

/** Redact query values everywhere, together with any known feed credentials. */
export function scrubFeedMessage(message: string, credentials: readonly string[] = []): string {
  const secrets = [...credentials];
  // Keep query values before blanking the URL, so repeated copies are scrubbed too.
  for (const match of message.matchAll(/https?:\/\/\S+/g)) {
    try {
      for (const value of new URL(match[0]).searchParams.values()) secrets.push(value);
    } catch {
      // Malformed URL-looking strings still receive redactUrl's fallback below.
    }
  }
  return redactSecrets(
    message.replace(/https?:\/\/\S+/g, (url) => redactUrl(url)),
    secrets,
  );
}
