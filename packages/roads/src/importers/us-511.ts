import { defineImporter } from "@openconditions/ingest-framework/importer";
import { parseCars, parseCarsSnapshot } from "../cars.js";
import { parseCarsSigns } from "../cars-signs.js";
import { events } from "../events.js";
import type { RoadReaderFeed } from "../feed-schema.js";
import { parseIbi511, parseIbi511Conditions } from "../ibi511.js";
import { parseOpen511 } from "../open511.js";

/** The platforms behind North America's 511 services. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/us-511",
  slots: {
    "roads/cars": { full: events({ parse: parseCars, report: parseCarsSnapshot }) },
    "roads/cars-signs": { full: parseCarsSigns },
    "roads/ibi511": { full: events({ parse: parseIbi511 }) },
    "roads/ibi511-conditions": { full: events({ parse: parseIbi511Conditions }) },
    "roads/open511": { full: events({ parse: parseOpen511 }) },
  },
});
