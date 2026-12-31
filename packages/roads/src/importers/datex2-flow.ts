import { defineImporter, wholeText } from "@openconditions/ingest-framework/importer";
import type { RoadReaderFeed } from "../feed-schema.js";
import { flows, measuredDataDocument } from "../flows.js";
import { parseDatexMeasuredData } from "../measuredData.js";
import { createSiteTableParser } from "../siteTable.js";
import { parseFranceComptageStations } from "../stations-france.js";
import { parseTravelTimes, travelTimeDocument } from "../travel-times/document.js";
import { createTravelTimeRoutesParser } from "../travel-times/routes.js";

/** The DATEX II measurements too large to hold whole, with the site and route tables they join. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/datex2-flow",
  slots: {
    "roads/datex2-measured": {
      full: flows(parseDatexMeasuredData),
      stream: measuredDataDocument,
      reference: {
        "datex2-sites": createSiteTableParser,
        "france-comptage-csv": wholeText(parseFranceComptageStations),
      },
    },
    "roads/datex2-travel-times": {
      full: parseTravelTimes,
      stream: travelTimeDocument,
      reference: { "datex2-travel-time-routes": createTravelTimeRoutesParser },
    },
  },
});
