import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { parseEffis } from "../formats/effis.js";
import { parseFirms } from "../formats/firms.js";
import { parseHms } from "../formats/hms.js";
import { parseSlstrFrp } from "../formats/slstr-frp.js";
import { parseWfigs } from "../formats/wfigs.js";

/** Wildfires and their smoke, seen by satellites and reported by agencies. */
export default defineImporter<HazardsReaderFeed>({
  family: "hazards/fires",
  slots: {
    "hazards/effis": { full: parseEffis },
    "hazards/firms": { full: parseFirms },
    "hazards/hms": { full: parseHms },
    "hazards/slstr-frp": { full: parseSlstrFrp },
    "hazards/wfigs": { full: parseWfigs },
  },
});
