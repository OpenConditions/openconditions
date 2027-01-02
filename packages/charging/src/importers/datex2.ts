import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { parseDatex2, parseDatex2Status } from "../formats/datex2.js";

/** DATEX II energy infrastructure tables and statuses. */
export default defineImporter<ChargingReaderFeed>({
  family: "charging/datex2",
  slots: {
    "charging/datex2": { full: parseDatex2, status: parseDatex2Status },
  },
});
