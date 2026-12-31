import { defineImporter } from "@openconditions/ingest-framework/importer";
import { parseDatexSituations, parseDatexSnapshot } from "../datex.js";
import { events } from "../events.js";
import type { RoadReaderFeed } from "../feed-schema.js";
import { parseElaboratedFlow } from "../flow-elaborated.js";
import { flows } from "../flows.js";
import { createPredefinedLocationsParser } from "../predefined-locations.js";

/** DATEX II situations, and the traffic data placed by predefined locations. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/datex2",
  slots: {
    "roads/datex2": {
      full: events({ parse: parseDatexSituations, report: parseDatexSnapshot }),
    },
    "roads/datex2-elaborated": {
      full: flows(parseElaboratedFlow),
      reference: { "datex2-locations": createPredefinedLocationsParser },
    },
  },
});
