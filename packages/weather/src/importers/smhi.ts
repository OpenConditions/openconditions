import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { WeatherReaderFeed } from "../feed-schema.js";
import { parseSmhi, parseSmhiStatus } from "../formats/smhi.js";

/** The Swedish weather service's Metobs stations. */
export default defineImporter<WeatherReaderFeed>({
  family: "weather/smhi",
  slots: {
    "weather/smhi-metobs": { full: parseSmhi, status: parseSmhiStatus },
  },
});
