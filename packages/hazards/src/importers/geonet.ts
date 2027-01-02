import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { GEONET_STATE_VERSION, parseGeonet, planGeonet } from "../geonet/reader.js";

/** New Zealand's earthquakes. */
export default defineImporter<HazardsReaderFeed>({
  family: "hazards/geonet",
  slots: {
    "hazards/geonet": {
      plan: planGeonet,
      full: parseGeonet,
      state: { version: GEONET_STATE_VERSION, reads: [GEONET_STATE_VERSION] },
    },
  },
});
