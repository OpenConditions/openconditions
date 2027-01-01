import { resolveInstanceId, secretsKeyFromEnv } from "@openconditions/core/server";
import {
  type CatalogFeed,
  type CredentialValues,
  requireCredential,
} from "@openconditions/ingest-framework";
import postgres from "postgres";
import { fetch as undiciFetch } from "undici";
import { JobRefused, type JobWork, runJob } from "../authority/auxiliary.js";
import { takeRole } from "../authority/takeover.js";
import { credentialSource } from "../credentials/source.js";
import { releaseArtifacts } from "../importers/artifacts.js";
import { imageRelease, importers, useArtifacts } from "../importers/installed.js";
import { viewOf } from "../instance/basis.js";
import { type Dependencies, dependenciesOf } from "../releases/dependencies.js";
import { readWithdrawals } from "../releases/store.js";

/** What a command works with once the instance let it. */
interface CommandRun extends JobWork {
  /**
   * What the instance holds for the feed's provider accounts, as a poll gets it: not
   * what was revoked or entered for another use.
   */
  credentials: () => Promise<CredentialValues>;
}

/** Runs one command's work on a feed; rejects when the instance does not let it ask the publisher. */
export type CommandWork = <T>(
  feed: CatalogFeed,
  run: (work: CommandRun) => Promise<T>,
) => Promise<T>;

/**
 * The work of an operator's command against the instance `instanceId` in `sql`:
 * under the `operator` role, which one command holds at a time, beside a running
 * service. Every request passes the same gate as a poll's and is reserved for
 * the feed, so neither side asks the publisher while the other does. A denial, a
 * revocation or a switch to a peer while it runs ends it.
 */
export function commandWork(
  sql: postgres.Sql,
  instanceId: string,
  command: string,
  transport: typeof fetch = undiciFetch as unknown as typeof fetch,
  env: NodeJS.ProcessEnv = process.env,
  own?: Dependencies,
): CommandWork {
  return async (feed, run) => {
    const taken = await takeRole(sql, { role: "operator", store: sql });
    if (taken.state !== "active") throw new JobRefused("another command is waiting for the role");
    const { lease } = taken;
    lease.started();
    const credentials = async () =>
      credentialSource(sql, {
        env,
        instanceId,
        secretsKey: secretsKeyFromEnv(env),
      }).of(feed);
    try {
      importers().refuse([...(await readWithdrawals(sql)).keys()]);
      let result: { value: Awaited<ReturnType<typeof run>> } | undefined;
      const ran = await runJob(
        { sql, authority: lease, fetch: transport },
        {
          command,
          instanceId,
          feed,
          ...(own
            ? {
                dependencies: [
                  ...own.shared,
                  ...(own.consumers[feed.id] ?? Object.values(own.consumers).flat()),
                ],
              }
            : {}),
        },
        async (work) => {
          result = { value: await run({ ...work, credentials }) };
          return true;
        },
      );
      if (ran === undefined || result === undefined) {
        throw new JobRefused(
          `${feed.id}: not asked, or not to the end. A poll of it runs, a request of one may still be under way, its publisher asked for a pause, a dependency was withdrawn, its display was denied, or it is read from a peer`,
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
  const instanceId = resolveInstanceId(env);
  const sql = postgres(requireCredential(env, "DATABASE_URL"), { max: 2 });
  try {
    // Checkout commands can use different bytes from the running service.
    const image = await imageRelease();
    const own = dependenciesOf(
      await viewOf({ ...image, voucher: { origin: "image" } }, { local: new Map() }),
    );
    useArtifacts(releaseArtifacts(image));
    return await run(commandWork(sql, instanceId, command, undefined, env, own));
  } finally {
    await sql.end();
  }
}
