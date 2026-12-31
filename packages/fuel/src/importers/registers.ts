import { defineImporter } from "@openconditions/ingest-framework/importer";
import { parseMinetur } from "../formats/minetur.js";
import { parsePrixCarburants } from "../formats/prix-carburants.js";

/** The national price registers. */
export default defineImporter({
  family: "fuel/registers",
  slots: {
    "fuel/minetur": { full: parseMinetur },
    "fuel/prix-carburants": { full: parsePrixCarburants },
  },
});
