import { coreLog } from "@openconditions/core/server";
import { type Catalog, requireCredential } from "@openconditions/ingest-framework";
import postgres from "postgres";
import { closeImporters } from "../importers/installed.js";
import { ingestRoleFromEnv } from "../ingest-role.js";
import { useInstalledRelease } from "../instance/context.js";
import { createOpenlrClient } from "../pipeline/run.js";
import { rawArchiveOptionsFromEnv } from "../raw/archive.js";
import { evictionPolicyFromEnv, evictRawPayloads, forgetMissingPayloads } from "../raw/evict.js";
import { confirmVolumeDestroyed, pendingPurges, purgeForbiddenRaw } from "../raw/purge.js";
import { historyDaysFromEnv } from "../record-jobs.js";
import { replayRaw } from "./raw-replay.js";

const USAGE = `usage: raw pin <hash> [--fixture <name>] [--source <id>]
       raw unpin <hash> [--source <id>]
       raw gc [--dry-run]
       raw purge [--volume-destroyed <role>]
       raw forget-missing [<source>...] [--apply]
       raw replay <source> --from <time> [--to <time>]`;

function options(args: readonly string[], allowed: readonly string[]) {
  const values = new Map<string, string>();
  for (let i = 2; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (
      !name ||
      !allowed.includes(name) ||
      values.has(name) ||
      !value?.trim() ||
      value.startsWith("-")
    )
      return;
    values.set(name, value);
  }
  return values;
}

/**
 * The raw-payload archive's operator commands:
 *  - `pin <hash>` keeps a payload whatever eviction would do — a golden
 *    fixture (`--fixture <name>`) or a payload under dispute;
 *  - `unpin <hash>` hands it back to eviction;
 *  - `gc` runs eviction now; `--dry-run` only reports what it would evict;
 *  - `purge` deletes now, from this process's archive, every file of a source
 *    whose raw files may be kept no longer, and names the volumes still to be
 *    cleaned. Run it with a stopped process's volume and role to clean that one.
 *    `--volume-destroyed <role>` confirms a volume that no longer exists;
 *  - `forget-missing [<source>...]`, in the primary, counts the held payloads
 *    whose blob is not in its archive (a retired heavy process's), and with
 *    `--apply` marks them evicted;
 *  - `replay <source> --from <time>` re-parses the source's archived polls
 *    with the current parser and lists what reads differently from what each
 *    poll stored.
 * `--source` narrows a hash to one source (the same response from two
 * sources is two payloads). Returns the process exit code.
 */
export async function runRawCommand(
  sql: postgres.Sql,
  args: readonly string[],
  out: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
  catalogue: () => Promise<Pick<Catalog, "feeds">> = () => useInstalledRelease(sql, env),
): Promise<number> {
  const usage = () => {
    out(USAGE);
    return 2;
  };
  const [command, hash] = args;
  if (
    (command === "pin" || command === "unpin") &&
    hash !== undefined &&
    /^[0-9a-f]{64}$/.test(hash)
  ) {
    const flags = options(args, command === "pin" ? ["--source", "--fixture"] : ["--source"]);
    if (!flags) return usage();
    const source = flags.get("--source");
    const fixture = flags.get("--fixture");
    const reason =
      command === "pin" ? (fixture !== undefined ? `fixture:${fixture}` : "manual") : null;
    const rows = await sql`
      UPDATE conditions.raw_payload SET pinned_reason = ${reason}
       WHERE hash = ${hash} AND (${source ?? null}::text IS NULL OR source_id = ${source ?? null})
       RETURNING source_id, evicted_at IS NOT NULL AS evicted`;
    if (rows.length === 0) {
      out(`no archived payload ${hash}${source ? ` of ${source}` : ""}`);
      return 1;
    }
    for (const r of rows) {
      out(
        `${command === "pin" ? "pinned" : "unpinned"} ${hash} of ${r["source_id"]}${r["evicted"] ? " (already evicted: its blob is gone)" : ""}`,
      );
    }
    return 0;
  }
  if (command === "gc") {
    if (args.length > 2 || (args.length === 2 && args[1] !== "--dry-run")) return usage();
    const dryRun = args[1] === "--dry-run";
    const result = await evictRawPayloads(sql, {
      dir: rawArchiveOptionsFromEnv(env).dir,
      policy: evictionPolicyFromEnv(now, env),
      historyDays: historyDaysFromEnv(env),
      dryRun,
    });
    const bySource = new Map<string, { payloads: number; bytes: number }>();
    for (const p of result.evict) {
      const s = bySource.get(p.sourceId) ?? { payloads: 0, bytes: 0 };
      s.payloads += 1;
      s.bytes += p.bytesStored;
      bySource.set(p.sourceId, s);
    }
    out(
      `${dryRun ? "would evict" : "evicted"} ${result.evict.length} payload(s); cap rung ${result.rung}`,
    );
    for (const [source, s] of [...bySource].sort(([a], [b]) => a.localeCompare(b))) {
      out(`  ${source}: ${s.payloads} payload(s), ${s.bytes} bytes`);
    }
    if (result.hotEvicted.length > 0) out(`  hot window cut for: ${result.hotEvicted.join(", ")}`);
    if (!dryRun) out(`purged ${result.purged} index row(s) of long-evicted payloads`);
    return 0;
  }
  if (command === "purge") {
    const destroyed = args[1] === "--volume-destroyed" ? args[2] : undefined;
    if (args.length !== (destroyed === undefined ? 1 : 3)) return usage();
    if (destroyed !== undefined) {
      if (destroyed !== "primary" && destroyed !== "heavy") return usage();
      const settled = await confirmVolumeDestroyed(sql, destroyed, now);
      out(`confirmed the ${destroyed} volume as destroyed for ${settled.length} source(s)`);
      for (const source of settled) out(`  ${source}`);
    } else {
      const { dir } = rawArchiveOptionsFromEnv(env);
      const { removed } = await purgeForbiddenRaw(sql, { dir, role: ingestRoleFromEnv(env), now });
      const total = [...removed.values()].reduce((a, b) => a + b, 0);
      out(`deleted ${total} payload(s) that may not be kept`);
      for (const [source, n] of removed) out(`  ${source}: ${n}`);
    }
    const pending = await pendingPurges(sql);
    for (const p of pending) {
      out(
        `still to be cleaned: ${p.sourceId} on the ${p.role} volume, since ${p.requestedAt.toISOString()}`,
      );
    }
    return pending.length > 0 ? 1 : 0;
  }
  if (command === "forget-missing") {
    if (ingestRoleFromEnv(env) !== "primary") {
      out(
        "run forget-missing in the primary: it forgets what is not in its own archive, which a heavy process's is not",
      );
      return 2;
    }
    const sources = args.slice(1).filter((arg) => arg !== "--apply");
    if (
      sources.some((id) => !id.trim() || id.startsWith("-")) ||
      args.indexOf("--apply") !== args.lastIndexOf("--apply")
    )
      return usage();
    const apply = args.includes("--apply");
    const result = await forgetMissingPayloads(sql, {
      dir: rawArchiveOptionsFromEnv(env).dir,
      sources,
      apply,
      now,
    });
    const total = [...result.forgotten.values()].reduce((a, b) => a + b, 0);
    out(
      `${apply ? "forgot" : "would forget"} ${total} payload(s) whose blob is not in this archive`,
    );
    for (const [source, n] of [...result.forgotten].sort(([a], [b]) => a.localeCompare(b))) {
      out(`  ${source}: ${n}`);
    }
    for (const source of result.left) {
      out(
        `  ${source}: left, another ingest process polls it (its blobs lie in that one's archive)`,
      );
    }
    if (!apply) out("run with --apply to mark them evicted");
    return 0;
  }
  if (command === "replay" && hash !== undefined && !hash.startsWith("--")) {
    const flags = options(args, ["--from", "--to"]);
    const from = flags?.get("--from");
    const to = flags?.get("--to");
    if (
      from === undefined ||
      Number.isNaN(Date.parse(from)) ||
      (to && Number.isNaN(Date.parse(to)))
    ) {
      return usage();
    }
    const feed = (await catalogue()).feeds.find((f) => f.id === hash);
    if (feed === undefined) {
      out(`no scheduled feed ${hash}`);
      return 1;
    }
    const report = await replayRaw(sql, {
      feed,
      from: new Date(from),
      ...(to ? { to: new Date(to) } : {}),
      dir: rawArchiveOptionsFromEnv(env).dir,
      openlrClient: createOpenlrClient(),
    });
    for (const p of report.polls) {
      if (p.reason) {
        out(`poll ${p.attemptId} at ${p.attemptedAt}: unavailable (${p.reason})`);
        continue;
      }
      out(
        `poll ${p.attemptId} at ${p.attemptedAt}: ${p.same} same, ${p.changed.length} changed, ` +
          `${p.created.length} new, ${p.gone.length} gone` +
          (p.unplaced.length > 0 ? `, ${p.unplaced.length} unplaced` : ""),
      );
      for (const id of p.changed) out(`  changed ${id}`);
      for (const id of p.created) out(`  new ${id}`);
      for (const id of p.gone) out(`  gone ${id}`);
    }
    if (report.polls.length === 0) out(`no archived poll of ${hash} since ${from}`);
    return 0;
  }
  return usage();
}

async function main(): Promise<void> {
  const databaseUrl = requireCredential(process.env, "DATABASE_URL");
  const sql = postgres(databaseUrl, { max: 1 });
  try {
    process.exitCode = await runRawCommand(sql, process.argv.slice(2), (line) =>
      process.stdout.write(`${line}\n`),
    );
  } finally {
    await sql.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .finally(closeImporters)
    .catch((error) => {
      coreLog.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
