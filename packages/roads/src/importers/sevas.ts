import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { RoadReaderFeed } from "../feed-schema.js";
import { parseSevasFeed } from "../sevas-feed.js";

/** North Rhine-Westphalia's restrictions for heavy vehicles. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/sevas",
  slots: {
    "roads/sevas": { full: parseSevasFeed },
  },
});
