import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testCatalogue } from "@openconditions/conformance";
import { type ParseContext, readCatalogDir, toCatalogFeed } from "@openconditions/ingest-framework";
import { weatherDomain } from "../../descriptor.js";

const FEEDS_DIR = join(import.meta.dirname, "..", "..", "..", "..", "..", "feeds");
export const { catalogue: weatherCatalogue, catalogFeed } = testCatalogue(
  FEEDS_DIR,
  weatherDomain,
  readCatalogDir,
  toCatalogFeed,
);

export const fixture = (name: string): Buffer =>
  readFileSync(join(import.meta.dirname, "..", "fixtures", name));

export const parseContext = (fetchedAt: string, cadenceSec = 300): ParseContext => ({
  fetchedAt,
  cadenceSec,
  reference: {},
});
