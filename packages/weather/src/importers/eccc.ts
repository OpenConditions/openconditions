import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { WeatherReaderFeed } from "../feed-schema.js";
import { parseEccc, parseEcccStatus } from "../formats/eccc.js";

/** Environment Canada's surface observations. */
export default defineImporter<WeatherReaderFeed>({
  family: "weather/eccc",
  slots: {
    "weather/eccc-swob": { full: parseEccc, status: parseEcccStatus },
  },
});
