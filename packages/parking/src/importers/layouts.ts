import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ParkingReaderFeed } from "../feed-schema.js";
import { parseLayout } from "../formats/layout.js";

/** The feeds a layout block and a mapping describe. */
export default defineImporter<ParkingReaderFeed>({
  family: "parking/layouts",
  slots: {
    "parking/csv": { full: parseLayout },
    "parking/geojson": { full: parseLayout },
    "parking/json": { full: parseLayout },
  },
});
