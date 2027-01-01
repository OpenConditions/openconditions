import { type CatalogFeed, requireCredential } from "@openconditions/ingest-framework";
import postgres from "postgres";
import { fetch as undiciFetch } from "undici";
import { JobRefused, type JobWork, runJob } from "../authority/auxiliary.js";
import { takeRole } from "../authority/takeover.js";

/** Runs one command's work on a feed; rejects when the instance does not let it ask the publisher. */
export type CommandWork = <T>(feed: CatalogFeed, run: (work: JobWork) => Promise<T>) => Promise<T>;

/**
 * The work of an operator's command against the instance in `sql`: under the
 * `operator` role, which one command holds at a time, beside a running service.
 * Every request passes the same gate as a poll's and is reserved for the feed,
 * so neither side asks the publisher while the other does.
 */
export function commandWork(
  sql: postgres.Sql,
  command: string,
  transport: typeof fetch = undiciFetch as unknown as typeof fetch,
): CommandWork {
  return async (feed, run) => {
    const taken = await takeRole(sql, { role: "operator", store: sql });
    if (taken.state !== "active") throw new JobRefused("another command is waiting for the role");
    const { lease } = taken;
    lease.started();
    try {
      let result: { value: Awaited<ReturnType<typeof run>> } | undefined;
      await runJob({ sql, authority: lease, fetch: transport }, { command, feed }, async (work) => {
        result = { value: await run(work) };
      });
      if (result === undefined) {
        throw new JobRefused(
          `${feed.id}: not asked. A poll of it runs, a request of one may still be under way, or its display was denied`,
        );
      }
      return result.value;
    } finally {
      await lease.release();
    }
  };
}

/** {@link commandWork} on the instance `DATABASE_URL` names, for one command. */
export async function withCommandWork<T>(
  command: string,
  run: (work: CommandWork) => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const sql = postgres(requireCredential(env, "DATABASE_URL"), { max: 2 });
  try {
    return await run(commandWork(sql, command));
  } finally {
    await sql.end();
  }
}
