import type postgres from "postgres";
import type { Allocation } from "../capacity/reservations.js";
import { knownCommit } from "./known-commit.js";
import type { WorkAuthority } from "./lease.js";
import { guardEffects, guardRole, type WorkPermit } from "./permit.js";
import { WorkSuperseded } from "./superseded.js";

/** What a transaction sees of the lease it read at its start, however long ago, for as long as it lasts. */
const ONE_SNAPSHOT = /\b(repeatable read|serializable)\b/i;

/**
 * `sql` for what a process does for its role alone: maintenance, derivations
 * and repairs. Every transaction commits only while the role is held
 * ({@link guardRole}), however late that is lost, so no such job has to check by
 * itself; none begins once it is in doubt. A job that takes longer than the lease
 * is renewed meanwhile and commits all the same. A statement outside a
 * transaction may only read: the maintenance pool starts read-only, and a job
 * that writes one there fails at once.
 */
export function underRole(
  sql: postgres.Sql,
  authority: Pick<WorkAuthority, "owner" | "assured" | "store">,
  permit?: WorkPermit,
  allocation?: Pick<Allocation, "hold">,
): postgres.Sql {
  type Run = (tx: postgres.TransactionSql) => unknown;
  const begin = async (...args: [Run] | [string, Run]) => {
    const [options, run] = args.length === 1 ? ["", args[0]] : args;
    if (/\bread only\b/i.test(options)) return sql.begin(options, run);
    const inDoubt = () => {
      const { role, incarnation } = authority.owner;
      return new WorkSuperseded({ sourceId: role, attemptId: incarnation }, "its role is in doubt");
    };
    if (!authority.assured) throw inDoubt();
    const write = async (tx: postgres.TransactionSql) => {
      await allocation?.hold(tx);
      const result = await run(tx);
      await guardRole(tx, authority.owner, ONE_SNAPSHOT.test(options) ? authority.store : tx);
      if (permit) await guardEffects(tx, permit);
      // Lost by this process's own clock, it stays lost whatever the database's says later.
      if (!authority.assured) throw inDoubt();
      return result;
    };
    return knownCommit(sql, write, { options: `read write ${options}`.trim() });
  };
  return new Proxy(sql, {
    get: (target, key) => (key === "begin" ? begin : Reflect.get(target, key)),
  });
}
