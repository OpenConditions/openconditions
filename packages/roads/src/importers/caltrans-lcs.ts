import { defineImporter } from "@openconditions/ingest-framework/importer";
import { parseCaltransLcs } from "../caltrans-lcs.js";
import type { RoadReaderFeed } from "../feed-schema.js";

/** Caltrans' lane closures. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/caltrans-lcs",
  slots: {
    "roads/caltrans-lcs": { full: parseCaltransLcs },
  },
});
