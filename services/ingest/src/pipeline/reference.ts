import { createHash } from "node:crypto";
import { coreLog } from "@openconditions/core/server";
import {
  type CatalogFeed,
  type CredentialValues,
  type FetchFn,
  feedEndpoint,
  feedSecretValues,
  NO_CREDENTIALS,
  redactSecrets,
  redactUrl,
  resolveEndpointUrls,
  resolveFeedTemplate,
} from "@openconditions/ingest-framework";
import { requestDigest } from "../acquisition/execution.js";
import type { WorkPermit } from "../authority/permit.js";
import { WorkSuperseded } from "../authority/superseded.js";
import { feedSecrets } from "../credentials/requirements.js";
import { type Compiled, importerOf } from "../importers/decode.js";
import { importers } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";
import { digestOnlyTee, type StreamTeeFactory } from "../raw/stream-tee.js";
import { bodyStreamFrom } from "./body-stream.js";
import { downloadDocument, readDocument } from "./held-document.js";
import { resolveMobilithekReference } from "./mobilithek-reference.js";
import { ReferenceCache } from "./reference-cache.js";

/**
 * The shortest time between two loads of a table a payload found outdated. A
 * publisher whose two documents disagree for hours must not have its table
 * downloaded on every poll.
 */
const OUTDATED_RELOAD_MS = 15 * 60_000;

// A process may retain at most one maximum-size reader artifact's worth of
// compiled tables. Under pressure the least recently used table goes first.
const MAX_TABLE_BYTES = 256 * 1024 * 1024;
let cache = new ReferenceCache(MAX_TABLE_BYTES);

export function clearReferenceCaches(): void {
  cache = new ReferenceCache(MAX_TABLE_BYTES);
}

/** The job has ended or moved to another execution. */
export function forgetReferences(feed: string): void {
  cache.forget(feed);
}

type Approval = Pick<WorkPermit, "approvalEpoch" | "generation">;

/** Only identical public representations may be shared across feeds. The
 * account identity, its exchanges and its actual inputs all bind private
 * representations. Only the digest lives beyond this request. */
function cacheKey(
  feed: CatalogFeed,
  credentials: CredentialValues,
  approval: Approval | undefined,
  representation: unknown,
): string | undefined {
  if (feed.rawRetention === "none" || feed.rights.retention === false) return undefined;
  const secrets = feedSecrets(feed);
  const account =
    feed.auth || secrets.length
      ? [feed.id, requestDigest(feed), secrets.map(({ name }) => [name, credentials[name]])]
      : undefined;
  return createHash("sha256")
    .update(
      JSON.stringify([
        representation,
        account,
        approval?.approvalEpoch,
        approval?.generation,
        feed.license,
        feed.terms,
        feed.permissions,
        feed.rights,
        feed.keepsRawFiles,
        feed.rawRetention,
        feed.policyIds,
      ]),
    )
    .digest("hex");
}

/**
 * Has the next poll load a reference endpoint again although its cadence is
 * not up, because a payload names something its table does not hold.
 */
export function referenceOutdated(feed: Pick<CatalogFeed, "id">, role: string): void {
  cache.outdated(feed.id, role);
}

/** The endpoint's request headers, their `${field}`s filled; undefined when it declares none. */
function requestInit(
  feed: CatalogFeed,
  role: string,
  credentials: CredentialValues,
): RequestInit | undefined {
  const headers = feedEndpoint(feed, role).headers;
  if (!headers) return undefined;
  return {
    headers: Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k, resolveFeedTemplate(feed, v, credentials)]),
    ),
  };
}

/**
 * Loads one reference endpoint of a feed (a site table, a station registry)
 * with the decoder it names, cached in-process for the endpoint's
 * `cadenceSec`, so a large table is not refetched on every poll. A table a
 * payload found outdated ({@link referenceOutdated}) is loaded earlier. A `url`
 * endpoint is fetched as written; a Mobilithek `reference` endpoint resolves,
 * each time it is due, to the latest file of its offer. Every request goes
 * through `fetchFn`, the poll's guarded fetch. The document is downloaded before
 * it takes a reader's place, and read through the tee, which archives it as a
 * raw reference payload when the poll keeps any.
 *
 * Otherwise never throws. Returns undefined when the URL names a credential that is not
 * set (a dormant table), or when loading fails with nothing cached; a later
 * failure with a warm cache returns the last good table, so a transient outage
 * never strips geometry mid-run.
 *
 * The table outlives the poll, so it is kept only while `permitted` says that
 * the poll still has its authority. One that lost it on the way rejects with
 * {@link WorkSuperseded}: what it fetched serves neither this poll nor another.
 * One that `signal` ended rejects with its reason.
 */
export async function loadReference(
  feed: CatalogFeed,
  role: string,
  fetchFn: FetchFn,
  now: () => number = Date.now,
  teeFor: StreamTeeFactory = digestOnlyTee,
  credentials: CredentialValues = NO_CREDENTIALS,
  runner: ImporterRunner = importers(),
  permitted: () => Promise<void> = async () => {},
  approval?: Approval,
  received?: () => void,
  signal?: AbortSignal,
): Promise<Compiled | undefined> {
  const endpoint = feedEndpoint(feed, role);
  const { decoder, reference, gzip = false } = endpoint;
  if (decoder === undefined) throw new Error(`feed ${feed.id}: endpoint ${role} has no decoder`);

  // Scrubs the feed's own secret values out of anything logged or archived:
  // the URL itself, and any error message that embeds it.
  const secrets = feedSecretValues(feed, credentials);
  const redact = (s: string) => redactSecrets(redactUrl(s), secrets);
  const binding = cache.begin(feed.id, role);
  let table: Compiled | undefined;
  let fresh = false;
  try {
    const url =
      reference === undefined ? resolveEndpointUrls(feed, role, credentials)[0] : undefined;
    if (reference === undefined && url === undefined) {
      binding.discard();
      return undefined;
    }
    const init = requestInit(feed, role, credentials);
    const importer = await importerOf(runner, feed);
    if (!binding.current()) return undefined;
    const key = cacheKey(feed, credentials, approval, [
      importer,
      decoder,
      gzip,
      reference ?? url,
      init?.headers,
    ]);
    const cached = binding.lookup(key);
    table = cached?.table;
    const early = cached?.outdated && now() - cached.triedAt >= OUTDATED_RELOAD_MS;
    if (!cached || now() - cached.fetchedAt >= endpoint.cadenceSec * 1000 || early) {
      if (cached) cached.triedAt = now();
      const target =
        reference === undefined ? url : await resolveMobilithekReference(reference, fetchFn);
      if (!target) throw new Error("no reference target");
      const label = redact(target);
      const document = await downloadDocument({
        url: target,
        init,
        gzip,
        label,
        name: `${label} ${decoder}`,
        open: bodyStreamFrom(fetchFn, redact),
        now: () => new Date(now()).toISOString(),
        signal,
      });
      const { decoded } = await readDocument(
        runner,
        document,
        {
          feed,
          mode: "reference",
          facts: { fetchedAt: document.fetchedAt },
          table: { role, decoder },
          ...(signal ? { signal } : {}),
        },
        teeFor,
      );
      if (!decoded.reference || decoded.reference.importer !== importer)
        throw new Error("no table from the selected reader");
      table = decoded.reference;
      fresh = true;
    }
  } catch (err) {
    if (!table || err instanceof WorkSuperseded) binding.discard();
    // The end of the poll is no failure of the download: there is nobody to give another table to.
    signal?.throwIfAborted();
    if (err instanceof WorkSuperseded) throw err;
    coreLog.warn(
      `[ingest] ${decoder} load failed for ${feed.id} (${role}):`,
      err instanceof Error ? redact(err.message) : err,
    );
  }
  if (!table || !binding.current()) return undefined;
  // A database error while checking permission must never select stale data.
  try {
    await permitted();
  } catch (err) {
    binding.discard();
    throw err;
  }
  if (!binding.current()) return undefined;
  if (fresh) {
    // A failed refresh can return a cached table. It remains due next poll.
    received?.();
    binding.store(table, now());
  }
  return table;
}
