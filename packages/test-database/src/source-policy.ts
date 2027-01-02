import type postgres from "postgres";

type Permission = "yes" | "no" | "unknown";
export type StoredPermissions = Partial<
  Record<"display" | "redistribute" | "derive" | "retain" | "commercial", Permission>
>;

/**
 * A source's effective policy as `conditions.source` stores it: every use
 * granted but those `permissions` states otherwise.
 */
export const storedPolicy = (permissions: StoredPermissions = {}) => ({
  permissions: {
    display: "yes",
    redistribute: "yes",
    derive: "yes",
    retain: "yes",
    commercial: "yes",
    ...permissions,
  },
  duties: { attributionRequired: null, changeNotice: null, shareAlike: false, notices: [] },
  denied: [],
  hold: null,
});

/** Puts {@link storedPolicy} in force for a stored source, without what an operator's decision does besides. */
export async function setPermissions(
  sql: postgres.Sql | postgres.TransactionSql,
  sourceId: string,
  permissions: StoredPermissions = {},
): Promise<void> {
  const policy = sql.json(storedPolicy(permissions));
  await sql`
    UPDATE conditions.source SET effective_policy = ${policy} WHERE id = ${sourceId}`;
  await sql`
    UPDATE conditions.source
       SET copy_withheld_since = CASE WHEN withheld @> '{copy}'
             THEN COALESCE(copy_withheld_since, clock_timestamp()) END
     WHERE id = ${sourceId}`;
}
