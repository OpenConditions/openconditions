import {
  type DocumentReader,
  defineImporter,
  type ParseContext,
  wholeText,
} from "@openconditions/ingest-framework/importer";
import type { RoadReaderFeed } from "../../feed-schema.js";
import { feedToSourceDescriptor } from "../../feeds.js";
import { flowContext, flowParseOutput, flows, sitesOf } from "../../flows.js";
import { flowOutput } from "../../sites/assemble.js";
import { createMeasuredDataParser, parseDatexMeasuredData } from "./measured-data.js";
import { createSiteTableParser } from "./site-table.js";
import { parseFranceComptageStations } from "./stations-france.js";

/**
 * A streaming reader of one DATEX II MeasuredData document (NDW's 70 MB
 * trafficspeed feed recurs every minute), so the document is never held as a
 * whole nor as a DOM: peak memory is the drafts plus a small per-site
 * accumulator. `close` throws on a document that broke off or could not be
 * read, so the last good publication stands.
 */
function measuredDataDocument(feed: RoadReaderFeed, parseCtx: ParseContext): DocumentReader {
  const ctx = flowContext(feed, parseCtx);
  const source = feedToSourceDescriptor(feed, new Date(ctx.now));
  const parser = createMeasuredDataParser(source, sitesOf(parseCtx));
  const decoder = new TextDecoder("utf-8");
  return {
    write: (chunk) => parser.write(decoder.decode(chunk, { stream: true })),
    close() {
      const tail = decoder.decode();
      if (tail !== "") parser.write(tail);
      const { readings, tableOutdated } = parser.close();
      const out = flowParseOutput(flowOutput(readings, { source, format: feed.format, ctx }));
      // A document that is refused says nothing of its table either.
      if (tableOutdated) parseCtx.referenceOutdated?.("sites");
      return out;
    },
  };
}

/**
 * The measured traffic slot as an importer in TypeScript. It ships nowhere:
 * tests run it beside the native one, which must answer alike, and take its
 * readings where no native reader can run.
 */
export default defineImporter<RoadReaderFeed>({
  family: "roads/datex2-measured",
  slots: {
    "roads/datex2-measured": {
      full: flows(parseDatexMeasuredData),
      stream: measuredDataDocument,
      reference: {
        "datex2-sites": createSiteTableParser,
        "france-comptage-csv": wholeText(parseFranceComptageStations),
      },
    },
  },
});
