import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { parseNswRfs } from "../formats/nsw-rfs.js";

/** The New South Wales Rural Fire Service's incidents. */
export default defineImporter<HazardsReaderFeed>({
  family: "hazards/nsw-rfs",
  slots: {
    "hazards/nsw-rfs": { full: parseNswRfs },
  },
});
