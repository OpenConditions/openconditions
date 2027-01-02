import type { FlowSites } from "../flow-output.js";
import { createPredefinedLocationsParser } from "../predefined-locations.js";
import type { SiteTableParser } from "../site-xml.js";
import { createSiteTableParser } from "./oracle/site-table.js";

/** Whole reference documents read at once, for tests: a reader is only ever given them in chunks. */

function read(input: string | Buffer, parser: SiteTableParser): FlowSites {
  parser.write(Buffer.isBuffer(input) ? input.toString("utf8") : input);
  return parser.close();
}

export const parseDatexSiteTable = (input: string | Buffer): FlowSites =>
  read(input, createSiteTableParser());

export const parsePredefinedLocations = (input: string | Buffer): FlowSites =>
  read(input, createPredefinedLocationsParser());

/** Records as the one publication of a DATEX II v2 document. */
export const publicationOf = (type: string, records: string): string =>
  `<d2LogicalModel xmlns="http://datex2.eu/schema/2/2_0" modelBaseVersion="2" ` +
  `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
  `<payloadPublication xsi:type="${type}">${records}</payloadPublication></d2LogicalModel>`;

export const siteTableOf = (records: string): string =>
  publicationOf("MeasurementSiteTablePublication", records);
