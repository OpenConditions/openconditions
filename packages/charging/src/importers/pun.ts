import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { parsePun, planPun } from "../formats/pun.js";

/** Italy's national single point of access. */
export default defineImporter<ChargingReaderFeed>({
  family: "charging/pun",
  slots: {
    "charging/pun": { full: parsePun, plan: planPun },
  },
});
