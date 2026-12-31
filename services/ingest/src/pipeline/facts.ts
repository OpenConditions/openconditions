import {
  type CatalogFeed,
  type Env,
  type FeedPayloads,
  feedSecretValues,
  type HeldPayload,
  redactSecrets,
} from "@openconditions/ingest-framework";

/**
 * Each role's URL as the catalogue writes it, its placeholders unfilled. A
 * value the feed keeps secret is blanked, should a local definition write one
 * out.
 */
export function endpointUrls(feed: CatalogFeed, env: Env = process.env): Record<string, string> {
  const secrets = feedSecretValues(feed, env);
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
