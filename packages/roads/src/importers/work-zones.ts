import { defineImporter } from "@openconditions/ingest-framework/importer";
import { parseCifs, parseCifsSnapshot } from "../cifs.js";
import { events } from "../events.js";
import type { RoadReaderFeed } from "../feed-schema.js";
import { parseWzdx } from "../wzdx.js";

/** Work zones in WZDx, and closures as Waze takes them. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/work-zones",
  slots: {
    "roads/cifs": {
      full: events({ parse: parseCifs, report: parseCifsSnapshot, expires: "partial" }),
    },
    "roads/wzdx": { full: events({ parse: parseWzdx }) },
  },
});
