import { readersOf } from "@openconditions/ingest-framework/test/readers";
import type { HazardsReaderFeed } from "../../feed-schema.js";
import cap from "../../importers/cap.js";
import events from "../../importers/events.js";
import fires from "../../importers/fires.js";
import geonet from "../../importers/geonet.js";
import jma from "../../importers/jma.js";
import nswRfs from "../../importers/nsw-rfs.js";

/** The domain's readers by format, for tests. */
export const hazardsReaders = readersOf<HazardsReaderFeed>([
  cap,
  events,
  fires,
  geonet,
  jma,
  nswRfs,
]);
