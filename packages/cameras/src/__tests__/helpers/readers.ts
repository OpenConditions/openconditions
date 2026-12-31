import { readersOf } from "@openconditions/ingest-framework/test/readers";
import type { CamerasReaderFeed } from "../../feed-schema.js";
import agencies from "../../importers/agencies.js";
import cells from "../../importers/cells.js";
import datex2 from "../../importers/datex2.js";
import layouts from "../../importers/layouts.js";

/** The domain's readers by format, for tests. */
export const camerasReaders = readersOf<CamerasReaderFeed>([agencies, cells, datex2, layouts]);
