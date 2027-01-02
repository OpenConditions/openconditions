import { readersOf } from "@openconditions/ingest-framework/test/readers";
import type { ChargingReaderFeed } from "../../feed-schema.js";
import cells from "../../importers/cells.js";
import datex2 from "../../importers/datex2.js";
import geofa from "../../importers/geofa.js";
import irve from "../../importers/irve.js";
import layouts from "../../importers/layouts.js";
import live from "../../importers/live.js";
import ocpi from "../../importers/ocpi.js";
import pun from "../../importers/pun.js";
import registers from "../../importers/registers.js";

/** The domain's readers by format, for tests. */
export const chargingReaders = readersOf<ChargingReaderFeed>([
  cells,
  datex2,
  geofa,
  irve,
  layouts,
  live,
  ocpi,
  pun,
  registers,
]);
