import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { parseLayout } from "../formats/layout.js";

/** The feeds a layout block and a mapping describe. */
export default defineImporter<ChargingReaderFeed>({
  family: "charging/layouts",
  slots: {
    "charging/csv": { full: parseLayout },
    "charging/geojson": { full: parseLayout },
    "charging/json": { full: parseLayout },
  },
});
