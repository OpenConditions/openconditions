import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ParkingReaderFeed } from "../feed-schema.js";
import { parseDbBahnpark } from "../formats/db-bahnpark.js";
import { parseHdb } from "../formats/hdb.js";
import { parseOpendatahub } from "../formats/opendatahub.js";
import { parseParkApiV3 } from "../formats/parkapi-v3.js";
import { parseRdw } from "../formats/rdw.js";
import { parseSbb } from "../formats/sbb.js";
import { parseTaipei } from "../formats/taipei.js";
import { parseTfnsw } from "../formats/tfnsw.js";
import { parseUtmc } from "../formats/utmc.js";

/** The formats one operator or platform writes. */
export default defineImporter<ParkingReaderFeed>({
  family: "parking/operators",
  slots: {
    "parking/db-bahnpark": { full: parseDbBahnpark },
    "parking/hdb": { full: parseHdb },
    "parking/opendatahub": { full: parseOpendatahub },
    "parking/parkapi-v3": { full: parseParkApiV3 },
    "parking/rdw": { full: parseRdw },
    "parking/sbb": { full: parseSbb },
    "parking/taipei": { full: parseTaipei },
    "parking/tfnsw": { full: parseTfnsw },
    "parking/utmc": { full: parseUtmc },
  },
});
