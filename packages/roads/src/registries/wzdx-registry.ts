import { jsonOf } from "@openconditions/ingest-framework/importer";
import type { WzdxListing } from "../auxiliary.js";

interface RegistryRow {
  active?: unknown;
  format?: unknown;
  version?: unknown;
  url?: unknown;
  feedname?: unknown;
  state?: unknown;
  issuingorganization?: unknown;
}

function isActive(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  return typeof raw === "string" && raw.trim().toLowerCase() === "true";
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The registry's `url` column is a Socrata URL object (`{ url }`); a plain string is read too. */
const urlOf = (raw: unknown): string =>
  text(raw !== null && typeof raw === "object" && "url" in raw ? raw.url : raw);

/**
 * The rows of the Socrata WZDx registry that list a feed the WZDx parser
 * understands: active, version 4.x or 3.1, labelled geojson or json, at a URL
 * of the web.
 */
export function readWzdxRegistry(body: Buffer): WzdxListing[] {
  const rows = jsonOf(body, "the WZDx registry");
  if (!Array.isArray(rows)) return [];
  const listings: WzdxListing[] = [];
  for (const row of rows as (RegistryRow | null)[]) {
    if (!isActive(row?.active)) continue;
    // Several publishers (Wisconsin, statewide Missouri) label an ordinary WZDx
    // FeatureCollection "json" rather than "geojson". The version gate is what
    // actually decides whether the v4 parser can read the body.
    if (!["geojson", "json"].includes(text(row?.format).toLowerCase())) continue;
    // 3.1 is admitted because the parser lifts its flat core fields into the v4
    // shape. Earlier 3.x revisions and the CWZ standard are different shapes
    // with no adapter, so they stay out.
    const version = text(row?.version);
    if (!version.startsWith("4") && !version.startsWith("3.1")) continue;
    const url = urlOf(row?.url);
    if (!/^https?:/i.test(url) || !URL.canParse(url)) continue;
    listings.push({
      url,
      name: text(row?.feedname),
      state: text(row?.state),
      organization: text(row?.issuingorganization),
    });
  }
  return listings;
}
