import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ParkingReaderFeed } from "../feed-schema.js";
import { parseOverpassParking } from "../formats/overpass.js";

/** The sources read one grid cell at a time. */
export default defineImporter<ParkingReaderFeed>({
  family: "parking/cells",
  slots: {
    "parking/overpass": { cell: parseOverpassParking },
  },
});
