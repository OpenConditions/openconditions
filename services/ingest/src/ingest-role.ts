import type { IngestRole } from "@openconditions/core/server";

const ROLE = "OPENCONDITIONS_INGEST_ROLE";

/** The process's role from `OPENCONDITIONS_INGEST_ROLE`: unset or empty, the primary. */
export function ingestRoleFromEnv(env: NodeJS.ProcessEnv = process.env): IngestRole {
  const raw = env[ROLE]?.trim().toLowerCase() ?? "";
  if (raw === "" || raw === "primary") return "primary";
  if (raw === "heavy") return "heavy";
  throw new Error(`${ROLE}: "${env[ROLE]}" is neither "primary" nor "heavy"`);
}
