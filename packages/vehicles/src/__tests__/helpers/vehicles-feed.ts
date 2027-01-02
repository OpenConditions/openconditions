import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testCatalogue } from "@openconditions/conformance";
import { type ParseContext, readCatalogDir, toCatalogFeed } from "@openconditions/ingest-framework";
import { vehiclesDomain } from "../../descriptor.js";

export const FEEDS_DIR = join(import.meta.dirname, "..", "..", "..", "..", "..", "feeds");

export const { catalogue: vehiclesCatalogue, catalogFeed } = testCatalogue(
  FEEDS_DIR,
  vehiclesDomain,
  readCatalogDir,
  toCatalogFeed,
);

export const fixture = (name: string): Buffer =>
  readFileSync(join(import.meta.dirname, "..", "fixtures", name));

export const parseContext = (fetchedAt: string, cadenceSec = 60): ParseContext => ({
  fetchedAt,
  cadenceSec,
  reference: {},
});
