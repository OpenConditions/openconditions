import {
  type CatalogFeed,
  type CredentialValues,
  feedSecretValues,
  redactSecrets,
  redactUrl,
  urlSecrets,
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

/** Redact what addresses hold of secrets everywhere, together with any known feed credentials. */
export function scrubFeedMessage(message: string, credentials: readonly string[] = []): string {
  const address = /https?:\/\/\S+/g;
  // Taken before the URL is blanked, so repeated copies are scrubbed too, and without
  // the punctuation of the sentence an address ends.
  const secrets = [...message.matchAll(address)]
    .flatMap(([url]) => urlSecrets(url))
    .map((value) => value.replace(/[.,;:)\]}'"]+$/, ""));
  return redactSecrets(message.replace(address, redactUrl), [...credentials, ...secrets]);
}
