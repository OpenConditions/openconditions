import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { VehiclesReaderFeed } from "../feed-schema.js";
import { parseDigitrafficMaintenance } from "../formats/digitraffic.js";
import { parseIowaAvl } from "../formats/iowa-avl.js";

/** The maintenance fleets authorities track. */
export default defineImporter<VehiclesReaderFeed>({
  family: "vehicles/fleets",
  slots: {
    "vehicles/digitraffic": { full: parseDigitrafficMaintenance },
    "vehicles/iowa-avl": { full: parseIowaAvl },
  },
});
