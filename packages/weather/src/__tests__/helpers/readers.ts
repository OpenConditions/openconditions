import { readersOf } from "@openconditions/ingest-framework/test/readers";
import type { WeatherReaderFeed } from "../../feed-schema.js";
import digitraffic from "../../importers/digitraffic.js";
import dwd from "../../importers/dwd.js";
import eccc from "../../importers/eccc.js";
import fmi from "../../importers/fmi.js";
import smhi from "../../importers/smhi.js";

/** The domain's readers by format, for tests. */
export const weatherReaders = readersOf<WeatherReaderFeed>([digitraffic, dwd, eccc, fmi, smhi]);
