import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { parseEipa, parseEipaStatus } from "../formats/eipa.js";
import { parseKeco, parseKecoStatus } from "../formats/keco.js";
import { parseOicp, parseOicpStatus } from "../formats/oicp.js";
import { parseTdx, parseTdxStatus } from "../formats/tdx.js";

/** The registers one publisher writes in its own format, with live states polled apart. */
export default defineImporter<ChargingReaderFeed>({
  family: "charging/live",
  slots: {
    "charging/eipa": { full: parseEipa, status: parseEipaStatus },
    "charging/keco": { full: parseKeco, status: parseKecoStatus },
    "charging/oicp": { full: parseOicp, status: parseOicpStatus },
    "charging/tdx": { full: parseTdx, status: parseTdxStatus },
  },
});
