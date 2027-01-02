import { defineImporter } from "@openconditions/ingest-framework/importer";
import { distinctCameras } from "../distinct.js";
import type { CamerasReaderFeed } from "../feed-schema.js";
import { parseCarsCctv } from "../formats/cars-cctv.js";
import { parseDigitraffic, parseDigitrafficStatus } from "../formats/digitraffic.js";
import { parseHkTdCameras } from "../formats/hk-td.js";
import { parseIbi511 } from "../formats/ibi511.js";
import { parseNps } from "../formats/nps.js";
import { parseQuebecCameras } from "../formats/quebec-cameras.js";
import { parseTdxCameras } from "../formats/tdx.js";
import { parseTfl } from "../formats/tfl.js";
import { parseTrafikverketCameras } from "../formats/trafikverket.js";
import { parseTripcheck } from "../formats/tripcheck.js";

/** The road and transport agencies' own camera lists. */
export default defineImporter<CamerasReaderFeed>({
  family: "cameras/agencies",
  slots: {
    "cameras/cars-cctv": { full: distinctCameras(parseCarsCctv) },
    "cameras/digitraffic": {
      full: distinctCameras(parseDigitraffic),
      status: parseDigitrafficStatus,
    },
    "cameras/hk-td": { full: distinctCameras(parseHkTdCameras) },
    "cameras/ibi511": { full: distinctCameras(parseIbi511) },
    "cameras/nps": { full: distinctCameras(parseNps) },
    "cameras/quebec-cameras": { full: distinctCameras(parseQuebecCameras) },
    "cameras/tdx": { full: distinctCameras(parseTdxCameras) },
    "cameras/tfl": { full: distinctCameras(parseTfl) },
    "cameras/trafikverket": { full: distinctCameras(parseTrafikverketCameras) },
    "cameras/tripcheck": { full: distinctCameras(parseTripcheck) },
  },
});
