import type postgres from "postgres";
import { roomReader, StorageGuard } from "../../capacity/guard.js";
import { testAuthority } from "./authority.js";

/** A poll sharing its role's real storage ledger and the instance's declared limits. */
export async function testStorage(sql: postgres.Sql, role: "primary" | "heavy" = "primary") {
  const { owner } = await testAuthority(sql, role);
  const guard = new StorageGuard(
    roomReader(sql, () => ({}), { raw: process.cwd() }),
    undefined,
    { sql, owner: () => owner },
  );
  await guard.look();
  return guard;
}
