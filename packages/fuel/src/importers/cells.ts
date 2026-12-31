import { defineImporter } from "@openconditions/ingest-framework/importer";
import { parseEcontrol } from "../formats/econtrol.js";
import { parseOverpassFuel } from "../formats/overpass.js";
import { parseTankerkoenig } from "../formats/tankerkoenig.js";

/** The sources read one grid cell at a time. */
export default defineImporter({
  family: "fuel/cells",
  slots: {
    "fuel/econtrol": { cell: parseEcontrol },
    "fuel/overpass": { cell: parseOverpassFuel },
    "fuel/tankerkoenig": { cell: parseTankerkoenig },
  },
});
