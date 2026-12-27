import type postgres from "postgres";

/** Serialize enrollment and operator decisions even before either row exists. */
export async function lockReporterKey(tx: postgres.TransactionSql, keyId: string): Promise<void> {
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`reporter:${keyId}`}, 0))`;
}
