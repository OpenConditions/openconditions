import { defineImporter } from "@openconditions/ingest-framework/importer";
import { distinctCameras } from "../distinct.js";
import type { CamerasReaderFeed } from "../feed-schema.js";
import { parseOverpassCameras } from "../formats/overpass.js";
import { parseWindy } from "../formats/windy.js";

/** The sources read one grid cell at a time. */
export default defineImporter<CamerasReaderFeed>({
  family: "cameras/cells",
  slots: {
    "cameras/overpass": { cell: distinctCameras(parseOverpassCameras) },
    "cameras/windy": { cell: distinctCameras(parseWindy) },
  },
});
