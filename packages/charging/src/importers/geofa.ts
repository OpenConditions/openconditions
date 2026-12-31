import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { parseGeofa } from "../formats/geofa.js";

/** Denmark's municipal facilities. */
export default defineImporter<ChargingReaderFeed>({
  family: "charging/geofa",
  slots: {
    "charging/geofa": { full: parseGeofa },
  },
});
