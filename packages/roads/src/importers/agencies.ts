import { defineImporter } from "@openconditions/ingest-framework/importer";
import { parseAutobahn } from "../autobahn.js";
import { parseCaltransCms } from "../caltrans-cms.js";
import { parseDigitraffic, parseDigitrafficSnapshot } from "../digitraffic.js";
import { events } from "../events.js";
import type { RoadReaderFeed } from "../feed-schema.js";
import { parseLtaSpeedBands } from "../flow-lta-speedbands.js";
import { parseNycDotFlow } from "../flow-nycdot.js";
import { parseOhgoFlow } from "../flow-ohgo.js";
import { parseTrafikverketFlow } from "../flow-trafikverket.js";
import { flows } from "../flows.js";
import { parseGddkia } from "../gddkia.js";
import { parseLtaIncidents } from "../lta.js";
import { parseOhgoEvents } from "../ohgo-events.js";
import { parseTrafikverket } from "../trafikverket.js";
import { parseVicDisruptions } from "../vic-disruptions.js";
import { parseWaWebeoc, parseWaWebeocSnapshot } from "../wa-webeoc.js";

/** The formats one road agency writes. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/agencies",
  slots: {
    "roads/autobahn": { full: events({ parse: parseAutobahn }) },
    "roads/caltrans-cms": { full: parseCaltransCms },
    "roads/digitraffic": {
      full: events({ parse: parseDigitraffic, report: parseDigitrafficSnapshot }),
    },
    "roads/gddkia": { full: events({ parse: parseGddkia }) },
    "roads/lta": { full: events({ parse: parseLtaIncidents }) },
    "roads/lta-speedbands": { full: flows(parseLtaSpeedBands) },
    "roads/nyc-dot": { full: flows(parseNycDotFlow) },
    "roads/ohgo": { full: flows(parseOhgoFlow) },
    "roads/ohgo-events": { full: events({ parse: parseOhgoEvents }) },
    "roads/trafikverket": { full: events({ parse: parseTrafikverket }) },
    "roads/trafikverket-flow": { full: flows(parseTrafikverketFlow) },
    "roads/vic-disruptions": { full: events({ parse: parseVicDisruptions }) },
    "roads/wa-webeoc": {
      full: events({ parse: parseWaWebeoc, report: parseWaWebeocSnapshot, expires: "always" }),
    },
  },
});
