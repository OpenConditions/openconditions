import {
  type CredentialPurpose,
  type SealedSecret,
  type SecretPlace,
  type SecretsKey,
  storedSecret,
} from "@openconditions/core/server";
import type postgres from "postgres";

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * The credentials entered here, in `conditions.provider_credential`. They are
 * written whole and never handed back: only the work of a feed that reads them
 * opens them.
 */

/** What the sets of one instance are sealed with and for. */
export interface CredentialKeeper {
  instanceId: string;
  secretsKey: SecretsKey;
}

/** One account's set as it is stored. */
export interface StoredSet {
  account: string;
  version: number;
  /** Advances when another account's values replace these. */
  identity: number;
  revokedAt: Date | null;
  revokedDigest: string | null;
  updatedAt: Date;
  /** By field; empty once revoked, and for an account that is only logged in. */
  fields: ReadonlyMap<string, { purpose: CredentialPurpose; sealed: SealedSecret }>;
}

const placeOf = (
  { instanceId }: CredentialKeeper,
  account: string,
  purpose: CredentialPurpose,
  field: string,
): SecretPlace => ({
  table: "provider_credential_value",
  column: "value",
  row: JSON.stringify([instanceId, account, purpose, field]),
});

/** The stored sets, of the named accounts or all, in one statement: each at one version. */
export async function readSets(
  sql: Sql,
  accounts?: readonly string[],
): Promise<Map<string, StoredSet>> {
  const rows = await sql<
    ({
      account: string;
      version: string;
      identity: number;
      revoked_at: Date | null;
      revoked_digest: string | null;
      updated_at: Date;
      field: string | null;
      purpose: CredentialPurpose | null;
    } & postgres.Row)[]
  >`
    SELECT c.account, c.version, c.identity, c.revoked_at, c.revoked_digest, c.updated_at,
           v.field, v.purpose, v.value_ciphertext, v.value_iv, v.value_tag
      FROM conditions.provider_credential c
      LEFT JOIN conditions.provider_credential_value v USING (account)
     WHERE ${accounts === undefined} OR c.account = ANY(${[...(accounts ?? [])]}::text[])
     ORDER BY c.account, v.field`;
  type Fields = Map<string, { purpose: CredentialPurpose; sealed: SealedSecret }>;
  const sets = new Map<string, StoredSet & { fields: Fields }>();
  for (const row of rows) {
    const { account, field, purpose } = row;
    const set = sets.get(account) ?? {
      account,
      version: Number(row.version),
      identity: row.identity,
      revokedAt: row.revoked_at,
      revokedDigest: row.revoked_digest,
      updatedAt: row.updated_at,
      fields: new Map() as Fields,
    };
    sets.set(account, set);
    if (field === null || purpose === null) continue;
    const sealed = storedSecret(row, {
      table: "provider_credential_value",
      column: "value",
      row: account,
    });
    if (sealed !== null) set.fields.set(field, { purpose, sealed });
  }
  return sets;
}

/** One value of a set in clear. Throws, naming no value, when it was sealed by another key or for another place. */
export function openField(
  keeper: CredentialKeeper,
  account: string,
  field: string,
  { purpose, sealed }: { purpose: CredentialPurpose; sealed: SealedSecret },
): string {
  return keeper.secretsKey.openText(sealed, placeOf(keeper, account, purpose, field));
}

/** What recognises one set of values again, without telling anything of them. */
export function setDigest(
  { instanceId, secretsKey }: CredentialKeeper,
  account: string,
  values: Readonly<Record<string, string>>,
): string {
  const fields = Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1));
  return secretsKey.fingerprint(
    JSON.stringify([instanceId, account, fields]),
    "provider credential",
  );
}

/** Replaces an account's whole set, or has it start one; `identity` says whose values they are. */
export async function writeSet(
  tx: postgres.TransactionSql,
  keeper: CredentialKeeper,
  account: string,
  identity: number,
  fields: ReadonlyMap<string, { purpose: CredentialPurpose; value: string }>,
): Promise<{ version: number }> {
  const [row] = await tx<{ version: string }[]>`
    INSERT INTO conditions.provider_credential AS c (account, identity)
    VALUES (${account}, ${identity})
    ON CONFLICT (account) DO UPDATE SET version = c.version + 1, identity = excluded.identity,
      revoked_at = NULL, updated_at = now()
    RETURNING version`;
  await tx`DELETE FROM conditions.provider_credential_value WHERE account = ${account}`;
  for (const [field, { purpose, value }] of fields) {
    const { ciphertext, iv, tag } = keeper.secretsKey.seal(
      value,
      placeOf(keeper, account, purpose, field),
    );
    await tx`
      INSERT INTO conditions.provider_credential_value
        (account, field, purpose, value_ciphertext, value_iv, value_tag)
      VALUES (${account}, ${field}, ${purpose}, ${Buffer.from(ciphertext)}, ${Buffer.from(iv)},
              ${Buffer.from(tag)})`;
  }
  return { version: Number(row?.version) };
}

/** Takes an account's values away for good; `digest` recognises them should they come back. */
export async function revokeSet(
  tx: postgres.TransactionSql,
  account: string,
  digest: string | undefined,
): Promise<{ version: number }> {
  const [row] = await tx<{ version: string }[]>`
    INSERT INTO conditions.provider_credential AS c (account, revoked_at, revoked_digest)
    VALUES (${account}, now(), ${digest ?? null})
    ON CONFLICT (account) DO UPDATE SET version = c.version + 1, revoked_at = now(),
      revoked_digest = COALESCE(excluded.revoked_digest, c.revoked_digest), updated_at = now()
    RETURNING version`;
  await tx`DELETE FROM conditions.provider_credential_value WHERE account = ${account}`;
  return { version: Number(row?.version) };
}
