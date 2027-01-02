import type { InterpretRegistry } from "@openconditions/ingest-framework";
import registries from "../../importers/registries.js";

/** Reads a registry with the domain's own importer, called in this process. */
export const readRegistry: InterpretRegistry = async (operation, body) => {
  const reader = registries.auxiliary[`roads/${operation.id}`]!({});
  return [...reader.write(body), ...reader.close()].map((item) => operation.item.parse(item));
};
