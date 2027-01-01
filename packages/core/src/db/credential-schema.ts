import { enumCheckSql } from "@openconditions/model";
import { sql } from "drizzle-orm";
import { bigint, check, foreignKey, integer, primaryKey, text } from "drizzle-orm/pg-core";
import { bytea, conditionsSchema, sealedSecretCheck, tstz } from "./columns.js";

/**
 * What a credential is used for, the least exposed first: it proves this
 * instance in a TLS handshake (`tls`), it is exchanged for a token (`token`), or
 * it goes out in the requests themselves (`request`). A value is sealed for the
 * use it was entered for, and serves no more exposed one.
 */
export const CREDENTIAL_PURPOSES = ["tls", "token", "request"] as const;
export type CredentialPurpose = (typeof CREDENTIAL_PURPOSES)[number];

/**
 * The accounts at providers whose credentials were entered here, each with one
 * set of values in `provider_credential_value` that is only ever replaced
 * whole. `version` advances with every replacement and revocation, and a poll
 * goes by the one it began with. `identity` advances when the values entered
 * are another account's: what was fetched under the earlier one serves nothing
 * more, and its feeds are reviewed again. A revoked account has no values, and
 * `revoked_digest`, keyed with the instance's secrets key, recognises the
 * revoked ones should they be given again. What a provider was asked for is
 * counted apart (`provider_account`) and survives all of this.
 */
export const providerCredential = conditionsSchema.table(
  "provider_credential",
  {
    account: text("account").primaryKey(),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    identity: integer("identity").notNull().default(1),
    revokedAt: tstz("revoked_at"),
    revokedDigest: text("revoked_digest"),
    updatedAt: tstz("updated_at").notNull().defaultNow(),
  },
  () => [check("provider_credential_version_check", sql`version > 0 AND identity > 0`)],
);

/**
 * The values of an account's set, each sealed with the instance's secrets key
 * and bound to the instance, the account, the purpose and the field: copied to
 * another row, or read for another purpose, it does not open. Nothing serves
 * one back.
 */
export const providerCredentialValue = conditionsSchema.table(
  "provider_credential_value",
  {
    account: text("account").notNull(),
    field: text("field").notNull(),
    purpose: text("purpose").notNull(),
    valueCiphertext: bytea("value_ciphertext").notNull(),
    valueIv: bytea("value_iv").notNull(),
    valueTag: bytea("value_tag").notNull(),
  },
  (t) => [
    primaryKey({ name: "provider_credential_value_pkey", columns: [t.account, t.field] }),
    foreignKey({
      name: "provider_credential_value_account_fkey",
      columns: [t.account],
      foreignColumns: [providerCredential.account],
    }).onDelete("cascade"),
    check(
      "provider_credential_value_purpose_check",
      sql.raw(enumCheckSql("purpose", CREDENTIAL_PURPOSES)),
    ),
    check("provider_credential_value_value_check", sealedSecretCheck("value")),
  ],
);
