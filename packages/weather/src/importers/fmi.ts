import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { WeatherReaderFeed } from "../feed-schema.js";
import { parseFmiWeather, parseFmiWeatherStatus } from "../formats/fmi.js";

/** The Finnish Meteorological Institute's road and synoptic stations. */
export default defineImporter<WeatherReaderFeed>({
  family: "weather/fmi",
  slots: {
    "weather/fmi-weather": { full: parseFmiWeather, status: parseFmiWeatherStatus },
  },
});
