import { defineImporter } from "@openconditions/ingest-framework/importer";
import { planSmn } from "../cap/smn-plan.js";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { parseCap } from "../formats/cap.js";
import { parseMeteoAlarm } from "../formats/meteoalarm.js";
import { parseNws } from "../formats/nws.js";

/** The warnings authorities issue as CAP alerts, plain or in an aggregator's dress. */
export default defineImporter<HazardsReaderFeed>({
  family: "hazards/cap",
  slots: {
    "hazards/cap": { full: parseCap, plan: planSmn },
    "hazards/meteoalarm": { full: parseMeteoAlarm },
    "hazards/nws": { full: parseNws },
  },
});
