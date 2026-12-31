import type { ReaderFeed } from "@openconditions/ingest-framework/importer";
import { readersOf } from "@openconditions/ingest-framework/test/readers";
import cells from "../../importers/cells.js";
import registers from "../../importers/registers.js";

/** The domain's readers by format, for tests. */
export const fuelReaders = readersOf<ReaderFeed>([cells, registers]);
