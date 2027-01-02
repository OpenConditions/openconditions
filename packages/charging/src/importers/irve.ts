import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { parseIrve, parseIrveStatus } from "../formats/irve.js";

/** France's consolidated IRVE register, with its dynamic file and tariffs. */
export default defineImporter<ChargingReaderFeed>({
  family: "charging/irve",
  slots: {
    "charging/irve": { full: parseIrve, status: parseIrveStatus },
  },
});
