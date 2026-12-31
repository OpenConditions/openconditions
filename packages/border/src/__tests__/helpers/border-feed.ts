import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testCatalogue } from "@openconditions/conformance";
import { type ParseContext, readCatalogDir, toCatalogFeed } from "@openconditions/ingest-framework";
import { borderDomain } from "../../descriptor.js";
import type { BorderCatalogFeed } from "../../feed-schema.js";

const FEEDS_DIR = join(import.meta.dirname, "..", "..", "..", "..", "..", "feeds");

export const { catalogue: borderCatalogue, catalogFeed } = testCatalogue(
  FEEDS_DIR,
  borderDomain,
  readCatalogDir,
  toCatalogFeed,
);

export const cbpFeed = (): BorderCatalogFeed => catalogFeed("us-cbp-waits");
export const cbsaFeed = (): BorderCatalogFeed => catalogFeed("ca-cbsa-waits");

export const fixture = (name: string): Buffer =>
  readFileSync(join(import.meta.dirname, "..", "fixtures", name));

export const parseContext = (fetchedAt: string): ParseContext => ({
  fetchedAt,
  cadenceSec: 900,
  reference: {},
});
