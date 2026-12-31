import { defineImporter, wholeBody, wholeText } from "@openconditions/ingest-framework/importer";
import type { RoadReaderFeed } from "../feed-schema.js";
import { readFintrafficFreeFlow, readFintrafficStations } from "../fintraffic-free-flow.js";
import { parseDigitrafficFlow } from "../flow.js";
import { parseBcnTramsFlow } from "../flow-bcn.js";
import { parseBonnFlow } from "../flow-bonn.js";
import { parseFintrafficFlow } from "../flow-fintraffic.js";
import { parseMadridFlow } from "../flow-madrid.js";
import { parseTurinFlow } from "../flow-turin.js";
import { parseWebtrisFlow } from "../flow-webtris.js";
import { flows } from "../flows.js";
import { parseHkDetectors, parseHkRawFlow } from "../hk.js";
import { parseMivConfig, parseMivFlow } from "../miv.js";
import { parseBcnTramsStations } from "../stations-bcn.js";
import { parseFintrafficStations } from "../stations-fintraffic.js";
import { parseWebtrisSites } from "../stations-webtris.js";

/** The road sensor networks, with the station registries that place them. */
export default defineImporter<RoadReaderFeed>({
  family: "roads/sensors",
  auxiliary: {
    "roads/fintraffic-free-flow": wholeBody(readFintrafficFreeFlow),
    "roads/fintraffic-stations": wholeBody(readFintrafficStations),
  },
  slots: {
    "roads/bcn-trams": {
      full: flows(parseBcnTramsFlow),
      reference: { "bcn-trams-csv": wholeText(parseBcnTramsStations) },
    },
    "roads/bonn": { full: flows(parseBonnFlow) },
    "roads/digitraffic-traffic-measurement": { full: flows(parseDigitrafficFlow) },
    "roads/fdt": { full: flows(parseTurinFlow) },
    "roads/fintraffic-tms": {
      full: flows(parseFintrafficFlow),
      reference: { "fintraffic-stations": wholeText(parseFintrafficStations) },
    },
    "roads/hk-td": {
      full: flows(parseHkRawFlow),
      reference: { "hk-detector-csv": wholeText(parseHkDetectors) },
    },
    "roads/informo": { full: flows(parseMadridFlow) },
    "roads/miv": {
      full: flows(parseMivFlow),
      reference: { "miv-config": wholeText(parseMivConfig) },
    },
    "roads/webtris": {
      full: flows(parseWebtrisFlow),
      reference: { "webtris-sites": wholeText(parseWebtrisSites) },
    },
  },
});
