import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { ParkingReaderFeed } from "../feed-schema.js";
import { parseDatex2 } from "../formats/datex2.js";
import { parseDatex2Light } from "../formats/datex2-light.js";

/** DATEX II parking tables and statuses, and the light profile of them. */
export default defineImporter<ParkingReaderFeed>({
  family: "parking/datex2",
  slots: {
    "parking/datex2": { full: parseDatex2 },
    "parking/datex2-light": { full: parseDatex2Light },
  },
});
