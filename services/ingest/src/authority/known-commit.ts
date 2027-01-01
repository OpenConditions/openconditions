import { setTimeout as sleep } from "node:timers/promises";
import type postgres from "postgres";

type Write<T> = (tx: postgres.TransactionSql) => Promise<T>;

/** How long the database is asked what became of a commit before nobody can say: well within a lease. */
const ASK_FOR_MS = 10_000;
const ASK_EVERY_MS = 250;
/** How long such a commit may still be on its way: after that its connection, which nobody listens to, is ended. */
const ARRIVES_WITHIN_MS = 2_000;

/** Whether a transaction took effect could not be found out: the database did not answer. */
export class CommitUnknown extends Error {}

/** A transaction that was about to commit, and how the database knows it. */
interface Written<T> {
  result: T;
  /** Null for one that wrote nothing. */
  xid: string | null;
  pid: number;
}

/**
 * Runs `write` in one transaction, and settles by what became of it in the
 * database: with its result once it is committed, and with its error once it
 * certainly is not. A connection that breaks between the commit and its
 * answer says neither, so the database is asked by the transaction's own id.
 * Whoever goes on after a commit, or tells of it, takes this way. Throws
 * {@link CommitUnknown} only where the database does not answer that either.
 * `ask` is where it is asked, default where it was written.
 */
export async function knownCommit<T>(
  sql: Pick<postgres.Sql, "begin">,
  write: Write<T>,
  { options, ask = sql as postgres.Sql }: { options?: string; ask?: postgres.Sql } = {},
): Promise<T> {
  let written: Written<T> | undefined;
  const run: Write<T> = async (tx) => {
    const result = await write(tx);
    const [id] = await tx<{ xid: string | null; pid: number }[]>`
      SELECT pg_current_xact_id_if_assigned()::text AS xid, pg_backend_pid() AS pid`;
    if (id === undefined) throw new Error("a transaction has no id");
    written = { result, ...id };
    return result;
  };
  try {
    return (await (options === undefined ? sql.begin(run) : sql.begin(options, run))) as T;
  } catch (err) {
    // It never came to its commit.
    if (written === undefined) throw err;
    const { xid, pid, result } = written as Written<T>;
    if (xid === null || (await isCommitted(ask, xid, pid, err))) return result;
    throw err;
  }
}

/** Asks until the transaction has ended one way or the other. */
async function isCommitted(
  sql: postgres.Sql,
  xid: string,
  pid: number,
  cause: unknown,
): Promise<boolean> {
  const since = performance.now();
  let closed = false;
  for (;;) {
    const waited = performance.now() - since;
    try {
      const [row] = await sql<{ status: string | null }[]>`
        SELECT pg_xact_status(${xid}::xid8) AS status`;
      if (row?.status === "committed") return true;
      if (row?.status === "aborted") return false;
      if (waited > ARRIVES_WITHIN_MS) {
        await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                   WHERE pid = ${pid} AND backend_xid = (${xid}::xid8)::xid`;
      }
    } catch (err) {
      // Away as well: asked again until the time is up, unless this process closed the pool.
      closed = (err as { code?: unknown }).code === "CONNECTION_ENDED";
    }
    if (closed || waited > ASK_FOR_MS) {
      throw new CommitUnknown("the database did not say whether a transaction was committed", {
        cause,
      });
    }
    await sleep(ASK_EVERY_MS);
  }
}
