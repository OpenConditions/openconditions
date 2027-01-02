import { defineImporter } from "@openconditions/ingest-framework/importer";
import { events } from "../events.js";
import type { RoadReaderFeed } from "../feed-schema.js";
import { parseFlatJson } from "../flatjson.js";
import { parseGeojsonFlow } from "../flow-geojson.js";
import { flows } from "../flows.js";
import { parseGeoJson } from "../geojson.js";

/** The feeds a field mapping describes. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/layouts",
  slots: {
    "roads/flatjson": { full: events({ parse: parseFlatJson }) },
    "roads/geojson": { full: events({ parse: parseGeoJson }) },
    "roads/geojson-flow": { full: flows(parseGeojsonFlow) },
  },
});
