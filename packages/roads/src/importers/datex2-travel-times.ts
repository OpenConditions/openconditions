import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { RoadReaderFeed } from "../feed-schema.js";
import { parseTravelTimes, travelTimeDocument } from "../travel-times/document.js";
import { createTravelTimeRoutesParser } from "../travel-times/routes.js";

/** DATEX II travel times, too large to hold whole, with the route table they join. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/datex2-travel-times",
  slots: {
    "roads/datex2-travel-times": {
      full: parseTravelTimes,
      stream: travelTimeDocument,
      reference: { "datex2-travel-time-routes": createTravelTimeRoutesParser },
    },
  },
});
