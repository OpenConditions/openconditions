import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { JMA_STATE_VERSION } from "../jma/checkpoint.js";
import { parseJma, planJma } from "../jma/reader.js";

/** The Japan Meteorological Agency's native earthquake, weather and volcano reports. */
export default defineImporter<HazardsReaderFeed>({
  family: "hazards/jma",
  slots: {
    "hazards/jma-xml": {
      plan: planJma,
      full: parseJma,
      state: { version: JMA_STATE_VERSION, reads: [JMA_STATE_VERSION] },
    },
  },
});
