import { sessionOf } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { slotOf } from "../domains.js";
import { dataRoles, statingRoles } from "./run-types.js";

/**
 * The endpoints of which a poll has to ask at least one to confirm what is current
 * (`StatesHeard.confirmed`), and so to measure the feed. A session's plan asks for
 * everything whenever it runs.
 */
export const confirmingRoles = (src: CatalogFeed): string[] =>
  sessionOf(slotOf(src), src) ? dataRoles(src) : statingRoles(src);
