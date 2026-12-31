import { defineImporter } from "@openconditions/ingest-framework/importer";
import { distinctCameras } from "../distinct.js";
import type { CamerasReaderFeed } from "../feed-schema.js";
import { parseLayout } from "../formats/layout.js";

/** The feeds a layout block and a mapping describe. */
export default defineImporter<CamerasReaderFeed>({
  family: "cameras/layouts",
  slots: {
    "cameras/csv": { full: distinctCameras(parseLayout) },
    "cameras/geojson": { full: distinctCameras(parseLayout) },
    "cameras/json": { full: distinctCameras(parseLayout) },
  },
});
