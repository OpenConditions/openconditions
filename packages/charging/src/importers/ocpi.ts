import { defineImporter, wholeBody } from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { parseDigitraffic, parseDigitrafficStatus } from "../formats/digitraffic.js";
import { parseIchTankeStrom, parseIchTankeStromStatus } from "../formats/ich-tanke-strom.js";
import { parseMyfah, parseMyfahStatus } from "../formats/myfah.js";
import { parseOcpi, parseOcpiStatus } from "../formats/ocpi.js";
import { readOcpiModules, readOcpiVersions } from "../formats/ocpi-discovery.js";
import { parseTiiDxp, parseTiiDxpStatus } from "../formats/tii-dxp.js";

/** OCPI modules, and the national publications that carry OCPI objects. */
export default defineImporter<ChargingReaderFeed>({
  family: "charging/ocpi",
  slots: {
    "charging/digitraffic": { full: parseDigitraffic, status: parseDigitrafficStatus },
    "charging/ich-tanke-strom": { full: parseIchTankeStrom, status: parseIchTankeStromStatus },
    "charging/myfah": { full: parseMyfah, status: parseMyfahStatus },
    "charging/ocpi": { full: parseOcpi, status: parseOcpiStatus },
    "charging/tii-dxp": { full: parseTiiDxp, status: parseTiiDxpStatus },
  },
  auxiliary: {
    "charging/ocpi-modules": wholeBody(readOcpiModules),
    "charging/ocpi-versions": wholeBody(readOcpiVersions),
  },
});
