import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { coreLog } from "@openconditions/core/server";
import { type SlotDescriptor, type SlotFacts, slotFacts } from "@openconditions/importer-contract";
import {
  type Catalog,
  type CatalogFeed,
  type CatalogResolver,
  type IngestDomain,
  loadCatalog,
  withResolvers,
} from "@openconditions/ingest-framework";
import { autobahnIndexResolver, wzdxRegistryResolver } from "@openconditions/roads/resolvers";
import { DOMAINS } from "./importers/registry.js";

/** The registry catalogues each domain's feeds may be found in. */
const RESOLVERS: Readonly<Record<string, readonly CatalogResolver[]>> = {
  roads: [autobahnIndexResolver, wzdxRegistryResolver],
};

/** The domains this service ingests, with their catalogue resolvers. */
export const INGEST_DOMAINS: readonly IngestDomain[] = DOMAINS.map((domain) =>
  withResolvers(domain, RESOLVERS[domain.id] ?? []),
);

/**
 * The baked-in catalogue, in both layouts the code runs in: the shipped
 * bundle (`dist/index.js` → `./feeds`, copied there by the ingest build) and a
 * source checkout (`src/domains.ts` → the repo's `feeds/`).
 */
function bakedFeedsDir(): string {
  const bundled = fileURLToPath(new URL("./feeds", import.meta.url));
  const repo = fileURLToPath(new URL("../../../feeds", import.meta.url));
  return existsSync(bundled) ? bundled : existsSync(repo) ? repo : bundled;
}

/**
 * The catalogue the service runs: the baked feeds, an operator's mount
 * (`OPENCONDITIONS_FEEDS_DIR`) and, when `OPENCONDITIONS_FEEDS_REMOTE_ENABLED`
 * is `true`, the remote bundle at `OPENCONDITIONS_FEEDS_REMOTE_URL`, whose last
 * good copy is kept in the state dir so it outlives a restart. With
 * `snapshotOnly` that copy is read and nothing is downloaded.
 */
export function loadIngestCatalog(
  env: NodeJS.ProcessEnv = process.env,
  opts: { snapshotOnly?: boolean } = {},
): Promise<Catalog> {
  const remoteUrl = env["OPENCONDITIONS_FEEDS_REMOTE_URL"];
  const remoteEnabled = env["OPENCONDITIONS_FEEDS_REMOTE_ENABLED"] === "true";
  if (remoteEnabled && !remoteUrl) {
    coreLog.warn(
      "[catalog] OPENCONDITIONS_FEEDS_REMOTE_ENABLED is true but OPENCONDITIONS_FEEDS_REMOTE_URL is not set; remote layer skipped",
    );
  }
  const remote =
    remoteEnabled && remoteUrl
      ? {
          url: remoteUrl,
          snapshotPath: join(
            env["OPENCONDITIONS_STATE_DIR"] || "/data",
            "feeds",
            "remote-snapshot.json",
          ),
          ...(opts.snapshotOnly ? { snapshotOnly: true } : {}),
        }
      : undefined;
  const mount = env["OPENCONDITIONS_FEEDS_DIR"];
  return loadCatalog(INGEST_DOMAINS, {
    baked: bakedFeedsDir(),
    ...(mount ? { mount } : {}),
    ...(remote ? { remote } : {}),
  });
}

/** The domain a feed belongs to; throws for one this service does not ingest. */
export function domainOf(feed: Pick<CatalogFeed, "id" | "domain">): IngestDomain {
  const domain = INGEST_DOMAINS.find((d) => d.id === feed.domain);
  if (!domain) throw new Error(`feed ${feed.id}: unknown domain ${feed.domain}`);
  return domain;
}

/** What the slot of a feed's format declares; throws for an unknown domain or format. */
export function slotOf(feed: Pick<CatalogFeed, "id" | "domain" | "format">): SlotDescriptor {
  const { slots } = domainOf(feed);
  const slot = Object.hasOwn(slots, feed.format) ? slots[feed.format] : undefined;
  if (!slot) throw new Error(`feed ${feed.id}: unknown ${feed.domain} format ${feed.format}`);
  return slot;
}

/** What a feed's slot covers, proves and costs. */
export const factsOf = (feed: Pick<CatalogFeed, "id" | "domain" | "format">): SlotFacts =>
  slotFacts(slotOf(feed));
