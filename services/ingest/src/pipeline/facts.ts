import {
  type CatalogFeed,
  type CredentialValues,
  type FeedPayloads,
  feedSecretValues,
  type HeldPayload,
  redactSecrets,
} from "@openconditions/ingest-framework";

/**
 * Each role's URL as the catalogue writes it, its placeholders unfilled: what a
 * reader is told of where its payload came from. A value the feed is read with
 * is blanked should an address hold it.
 */
export function endpointUrls(
  feed: CatalogFeed,
  credentials: CredentialValues,
): Record<string, string> {
  const secrets = feedSecretValues(feed, credentials);
  return Object.fromEntries(
    Object.entries(feed.endpoints).flatMap(([role, { url }]) =>
      url === undefined ? [] : [[role, redactSecrets(url, secrets)]],
    ),
  );
}

/** Payloads as fetched, as a decode takes them. */
export function plainPayloads(payloads: FeedPayloads): Record<string, HeldPayload[]> {
  return Object.fromEntries(
    Object.entries(payloads).map(([role, buffers]) => [
      role,
      buffers.map((data) => ({ data, gzipped: false, bytes: data.length })),
    ]),
  );
}
