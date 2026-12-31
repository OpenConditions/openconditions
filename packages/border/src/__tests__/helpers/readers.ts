import { readersOf } from "@openconditions/ingest-framework/test/readers";
import type { BorderReaderFeed } from "../../feed-schema.js";
import waits from "../../importers/waits.js";

/** The domain's readers by format, for tests. */
export const borderReaders = readersOf<BorderReaderFeed>([waits]);
