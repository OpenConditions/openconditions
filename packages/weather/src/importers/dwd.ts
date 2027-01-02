import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { WeatherReaderFeed } from "../feed-schema.js";
import { parseDwd } from "../formats/dwd.js";

/** The German weather service's ten-minute station files. */
export default defineImporter<WeatherReaderFeed>({
  family: "weather/dwd",
  slots: {
    "weather/dwd-cdc-10min": { full: parseDwd },
  },
});
