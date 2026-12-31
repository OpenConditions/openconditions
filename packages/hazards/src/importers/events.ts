import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { parseEonet } from "../formats/eonet.js";
import { parseGdacs } from "../formats/gdacs.js";
import { parseUsgs } from "../formats/usgs.js";

/** The global lists of earthquakes and other natural events. */
export default defineImporter<HazardsReaderFeed>({
  family: "hazards/events",
  slots: {
    "hazards/eonet": { full: parseEonet },
    "hazards/gdacs": { full: parseGdacs },
    "hazards/usgs": { full: parseUsgs },
  },
});
