import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testCatalogue } from "@openconditions/conformance";
import {
  type CatalogFeed,
  type ParseContext,
  readCatalogDir,
  toCatalogFeed,
} from "@openconditions/ingest-framework";
import { fuelDomain } from "../../descriptor.js";

const FEEDS_DIR = join(import.meta.dirname, "..", "..", "..", "..", "..", "feeds");
const { catalogFeed } = testCatalogue(FEEDS_DIR, fuelDomain, readCatalogDir, toCatalogFeed);

export const mineturFeed = (): CatalogFeed => catalogFeed("es-minetur-fuel");
export const prixCarburantsFeed = (): CatalogFeed => catalogFeed("fr-prixcarburants-fuel");
export const tankerkoenigFeed = (): CatalogFeed => catalogFeed("de-tankerkoenig-fuel");
export const econtrolFeed = (): CatalogFeed => catalogFeed("at-econtrol-fuel");
export const osmFuelFeed = (): CatalogFeed => catalogFeed("osm-fuel");

export const fixture = (name: string): Buffer =>
  readFileSync(join(import.meta.dirname, "..", "fixtures", name));

export const parseContext = (fetchedAt: string): ParseContext => ({
  fetchedAt,
  cadenceSec: 900,
  reference: {},
});
