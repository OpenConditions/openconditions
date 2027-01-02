import {
  type CatalogFeed,
  type CredentialValues,
  feedEndpoint,
  feedSecretValues,
  NO_CREDENTIALS,
  type PayloadDigest,
  redactSecrets,
  redactUrl,
  resolveEndpointUrls,
  resolveFeedTemplate,
} from "@openconditions/ingest-framework";
import type { DecodeRequest, DecodeResult } from "../importers/decode.js";
import type { ImporterRunner } from "../importers/runner.js";
import { digestOnlyTee, type StreamTeeFactory } from "../raw/stream-tee.js";
import type { BodyStreamFactory } from "./body-stream.js";
import { downloadDocument, type HeldDocument, readDocument } from "./held-document.js";

/** The single URL a streamed feed reads: its main endpoint, resolved. */
function streamUrl(feed: CatalogFeed, credentials: CredentialValues): string {
  const urls = resolveEndpointUrls(feed, "main", credentials);
  const [firstUrl] = urls;
  if (urls.length === 1 && firstUrl !== undefined) return firstUrl;
  if (urls.length === 0) throw new Error(`feed ${feed.id} has no streamable url`);
  throw new Error(`feed ${feed.id} resolved to ${urls.length} urls; expected one`);
}

/** The main endpoint's request: its method, body and headers, their `${field}`s filled. */
function requestInit(feed: CatalogFeed, credentials: CredentialValues): RequestInit | undefined {
  const endpoint = feedEndpoint(feed, "main");
  const fill = (template: string) => resolveFeedTemplate(feed, template, credentials);
  const headers = endpoint.headers
    ? Object.fromEntries(Object.entries(endpoint.headers).map(([k, v]) => [k, fill(v)]))
    : undefined;
  if (endpoint.method !== "POST") return headers ? { headers } : undefined;
  return {
    method: "POST",
    ...(endpoint.body !== undefined ? { body: fill(endpoint.body) } : {}),
    ...(headers ? { headers } : {}),
  };
}

/** Downloads the document of a feed whose format reads it as a stream. */
export function fetchStreamedBody(
  feed: CatalogFeed,
  open: BodyStreamFactory,
  now: () => string = () => new Date().toISOString(),
  credentials: CredentialValues = NO_CREDENTIALS,
  signal?: AbortSignal,
): Promise<HeldDocument> {
  const url = streamUrl(feed, credentials);
  return downloadDocument({
    url,
    init: requestInit(feed, credentials),
    gzip: feedEndpoint(feed, "main").gzip ?? false,
    label: redactSecrets(redactUrl(url), feedSecretValues(feed, credentials)),
    name: feed.id,
    open,
    now,
    signal,
  });
}

/**
 * Decodes a downloaded document with its slot's stream reader. Anything it
 * cannot read throws, so the last good publication stands.
 */
export function streamFeed(
  runner: ImporterRunner,
  feed: CatalogFeed,
  body: HeldDocument,
  request: Pick<DecodeRequest, "facts" | "reference" | "signal" | "turn">,
  teeFor: StreamTeeFactory = digestOnlyTee,
): Promise<{ decoded: DecodeResult; payload: PayloadDigest }> {
  const facts = { ...request.facts, fetchedAt: body.fetchedAt };
  return readDocument(runner, body, { ...request, feed, mode: "stream", facts }, teeFor);
}
