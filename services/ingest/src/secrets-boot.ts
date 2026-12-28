import {
  assertStoredSecretsOpen,
  INSTANCE_KEY_SECRETS,
  ISSUER_KEY_SECRETS,
  type SecretsKey,
  sealSecretsKeyCheck,
  secretsKeyFromEnv,
  verifySecretsKeyCheck,
} from "@openconditions/core/server";
import type postgres from "postgres";
import { assertGrantsOpen } from "./oauth-grants.js";

// Read and validate the key before migrations touch the database.
export { secretsKeyFromEnv as readIngestSecretsKey };

/**
 * After the migrations: opens every stored OAuth2 grant, issuer key and
 * federation instance key, then seals the secrets key check row the other
 * services verify their key against (once; a row already there must open
 * with this key). A key that is not the one in use stops the start, naming
 * what it could not open; the stored secrets come first, so such a key never
 * seals the check row, even when the row was deleted by hand. A standby
 * verifies the existing check row without ever creating one.
 */
export async function checkIngestSecrets(
  sql: postgres.Sql,
  key: SecretsKey,
  mode: "seal" | "verify" = "seal",
): Promise<void> {
  await assertGrantsOpen(sql, key);
  await assertStoredSecretsOpen(sql, key, ISSUER_KEY_SECRETS);
  await assertStoredSecretsOpen(sql, key, INSTANCE_KEY_SECRETS);
  if (mode === "seal") await sealSecretsKeyCheck(sql, key);
  else if ((await verifySecretsKeyCheck(sql, key)) !== "match") {
    throw new Error("no sealed secrets key to verify for ingest handover");
  }
}
