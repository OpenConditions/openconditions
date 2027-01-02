import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ParkingReaderFeed } from "../feed-schema.js";
import { parseVegvesenParkreg } from "../formats/vegvesen-parkreg.js";

/** Norway's national parking register. */
export default defineImporter<ParkingReaderFeed>({
  family: "parking/parkreg",
  slots: {
    "parking/vegvesen-parkreg": { full: parseVegvesenParkreg },
  },
});
