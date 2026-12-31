import { readersOf } from "@openconditions/ingest-framework/test/readers";
import type { ParkingReaderFeed } from "../../feed-schema.js";
import cells from "../../importers/cells.js";
import datex2 from "../../importers/datex2.js";
import layouts from "../../importers/layouts.js";
import operators from "../../importers/operators.js";
import parkreg from "../../importers/parkreg.js";

/** The domain's readers by format, for tests. */
export const parkingReaders = readersOf<ParkingReaderFeed>([
  cells,
  datex2,
  layouts,
  operators,
  parkreg,
]);
