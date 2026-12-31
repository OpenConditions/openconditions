import { defineImporter, wholeBody } from "@openconditions/ingest-framework/importer";
import { readAutobahnIndex } from "../registries/autobahn-index.js";
import { readWzdxRegistry } from "../registries/wzdx-registry.js";

/** The registries that list feeds instead of carrying one. */
export default defineImporter({
  family: "roads/registries",
  auxiliary: {
    "roads/autobahn-index": wholeBody(readAutobahnIndex),
    "roads/wzdx-registry": wholeBody(readWzdxRegistry),
  },
});
