import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { parseGeonet } from "../formats/geonet.js";

/** New Zealand's earthquakes. */
export default defineImporter<HazardsReaderFeed>({
  family: "hazards/geonet",
  slots: {
    "hazards/geonet": { full: parseGeonet },
  },
});
