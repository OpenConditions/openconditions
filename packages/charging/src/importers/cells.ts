import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { parseOcm } from "../formats/ocm.js";
import { parseOverpassCharging } from "../formats/overpass.js";

/** The sources read one grid cell at a time. */
export default defineImporter<ChargingReaderFeed>({
  family: "charging/cells",
  slots: {
    "charging/ocm": { cell: parseOcm },
    "charging/overpass": { cell: parseOverpassCharging },
  },
});
