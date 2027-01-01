import type { HostPair } from "@openconditions/importer-contract";
import journal from "../../../../packages/core/drizzle/meta/_journal.json" with { type: "json" };
import service from "../../package.json" with { type: "json" };

const latest = journal.entries.at(-1);
if (!latest) throw new Error("the importer host has no database revision");

/** The ingest package versions Core's importer host. Changing execution retires admitted work. */
export const HOST_PAIR: HostPair = {
  core: service.version,
  execution: "x1",
  schema: latest.when,
};
