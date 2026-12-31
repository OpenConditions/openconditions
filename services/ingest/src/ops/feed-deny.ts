import { parseArgs } from "node:util";
import { resolveInstanceId, strictCredential } from "@openconditions/core/server";
import { DATA_USES, type DataUse } from "@openconditions/ingest-framework";
import postgres from "postgres";
import { DenialRefused, denySources } from "../acquisition/deny.js";
import { FEEDS } from "../acquisition/names.js";

/** Denied without `--use`: everything but keeping raw files, whose denial deletes them. */
const DEFAULT_USES: readonly DataUse[] = DATA_USES.filter((use) => use !== "retain");

const USAGE = `usage: feed-deny [--use <use>]... <feed id>...

Stops asking the named feeds for data and withdraws uses of what is kept of
them, their children included, at once: whether or not ingest runs, and
whatever its configuration or catalogue says. Only feed-review --retained
lifts it again.

  --use  one of ${DATA_USES.join(", ")}; repeatable.
         Without it: ${DEFAULT_USES.join(", ")}.
         Denying retain also deletes the raw files kept of the feeds.`;

export interface FeedDenyDeps {
  env?: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Opens the ingest database; tests pass theirs. */
  connect?: (url: string) => postgres.Sql;
}

export async function runFeedDenyCommand(
  args: readonly string[],
  deps: FeedDenyDeps,
): Promise<number> {
  const env = deps.env ?? process.env;
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (error) {
    deps.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals: ids } = parsed;
  if (values.help) {
    deps.out(USAGE);
    return 0;
  }
  const uses = values.use ?? DEFAULT_USES;
  const unknown = uses.find((use) => !(DATA_USES as readonly string[]).includes(use));
  if (ids.length === 0 || unknown !== undefined) {
    deps.err(
      `${unknown === undefined ? "name the feeds to deny" : `"${unknown}" is no use of data`}\n${USAGE}`,
    );
    return 2;
  }
  const url = strictCredential(env, "DATABASE_URL");
  if (url === undefined) {
    deps.err("DATABASE_URL is not set: a denial is written to the ingest database");
    return 2;
  }
  const sql = (deps.connect ?? connect)(url);
  try {
    const { denied, unchanged, revision } = await denySources(sql, resolveInstanceId(env), {
      ids,
      uses: uses as readonly DataUse[],
    });
    if (denied.length > 0) {
      deps.out(`Denied ${uses.join(", ")} at revision ${revision}: ${denied.join(", ")}`);
      deps.out(`Remove them from ${FEEDS} too, so the next start does not ask for a review.`);
    }
    if (unchanged.length > 0) deps.out(`Already denied: ${unchanged.join(", ")}`);
    const purges = await sql<{ source_id: string; role: string }[]>`
      SELECT source_id, role FROM conditions.raw_purge
       WHERE completed_at IS NULL AND source_id = ANY(${[...denied, ...unchanged]}::text[])
       ORDER BY source_id, role`;
    for (const { source_id, role } of purges) {
      deps.out(`Raw files of ${source_id} are still to be deleted on the ${role} process's volume`);
    }
    return 0;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    deps.err(
      error instanceof DenialRefused
        ? why
        : `The denial could not be confirmed: ${why}\n` +
            "Stop ingest, the public API and federation until it can.",
    );
    return 1;
  } finally {
    await sql.end();
  }
}

const connect = (url: string) => postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 30 });

function parse(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { use: { type: "string", multiple: true }, help: { type: "boolean" } },
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runFeedDenyCommand(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
      process.exitCode = 1;
    },
  );
}
