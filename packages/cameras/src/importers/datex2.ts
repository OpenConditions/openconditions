import { defineImporter } from "@openconditions/ingest-framework/importer";
import { distinctCameras } from "../distinct.js";
import type { CamerasReaderFeed } from "../feed-schema.js";
import { parseDatex2Cameras } from "../formats/datex2.js";

/** The DATEX II device publications. */
export default defineImporter<CamerasReaderFeed>({
  family: "cameras/datex2",
  slots: {
    "cameras/datex2": { full: distinctCameras(parseDatex2Cameras) },
  },
});
