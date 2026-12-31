import { defineImporter } from "@openconditions/ingest-framework/importer";
import type { WeatherReaderFeed } from "../feed-schema.js";
import { parseDigitrafficWeather, parseDigitrafficWeatherStatus } from "../formats/digitraffic.js";

/** Fintraffic's road weather stations. */
export default defineImporter<WeatherReaderFeed>({
  family: "weather/digitraffic",
  slots: {
    "weather/digitraffic-weather": {
      full: parseDigitrafficWeather,
      status: parseDigitrafficWeatherStatus,
    },
  },
});
