import { readersOf } from "@openconditions/ingest-framework/test/readers";
import type { VehiclesReaderFeed } from "../../feed-schema.js";
import fleets from "../../importers/fleets.js";

/** The domain's readers by format, for tests. */
export const vehiclesReaders = readersOf<VehiclesReaderFeed>([fleets]);
