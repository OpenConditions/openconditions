import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { BorderReaderFeed } from "../feed-schema.js";
import { parseCbp } from "../formats/cbp.js";
import { parseCbsa } from "../formats/cbsa.js";
import { parseGranica } from "../formats/granica.js";

/** The inspecting agencies' wait times. */
export default defineImporter<BorderReaderFeed>({
  family: "border/waits",
  slots: {
    "border/cbp-bwt": { full: parseCbp },
    "border/cbsa-bwt": { full: parseCbsa },
    "border/granica-html": { full: parseGranica },
  },
});
