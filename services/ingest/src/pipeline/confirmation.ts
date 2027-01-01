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

/** The seconds between polls that can confirm it, with every endpoint asked when it is due. */
export function confirmationSec(src: CatalogFeed): number {
  const intervals = (roles: readonly string[]) =>
    roles.map((role) => src.endpoints[role]?.cadenceSec ?? src.cadenceSec);
  // Without anything kept between polls, each one waits for every endpoint.
  return src.rawRetention === "none"
    ? Math.max(...intervals(dataRoles(src)))
    : Math.min(...intervals(confirmingRoles(src)));
}
