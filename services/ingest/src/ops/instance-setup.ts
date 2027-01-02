import type { SecretsKey } from "@openconditions/core/server";
import type { Actor, Decision } from "../instance/decisions.js";
import type { InstanceOperations } from "../instance/operations.js";
import { readBundleFile } from "../releases/bundle.js";
import { readPlainFile } from "../releases/release.js";
import { MAX_FILE_BYTES, RECOVERY_KEY, recoveryKeyFromEnv, recoveryKeyOf } from "../setup/file.js";
import type { Rekeyed } from "../setup/rekey.js";
import type { RestoredSetup, VerifiedSetup } from "../setup/restore.js";
import { needLines, productLines, recoveryLines } from "./instance-text.js";

/** The `instance setup` commands: writing the setup down, and bringing it back. */

/** The options of theirs. */
interface SetupOptions {
  out?: string;
  "recovery-key"?: string;
  bundle?: string;
  "without-sealed"?: boolean;
  "discard-sealed"?: boolean;
  "previous-stopped"?: boolean;
  "restrictions-current"?: boolean;
  backup?: string;
  "taken-at"?: string;
}

export interface SetupCall {
  /** What follows `instance setup`. */
  args: readonly string[];
  options: SetupOptions;
  env: NodeJS.ProcessEnv;
  operations: InstanceOperations;
  /** Who acts, and why; throws where no reason was given. */
  who: () => Actor;
  say: (value: unknown, lines: () => string[]) => void;
  decided: (decision: Decision, more?: readonly string[]) => number;
  /** Rejects the command line with what is wrong with it. */
  misused: (message: string) => never;
}

async function recoveryKey({ options, env, misused }: SetupCall): Promise<SecretsKey> {
  const named = options["recovery-key"];
  const key =
    named === undefined
      ? recoveryKeyFromEnv(env)
      : recoveryKeyOf((await readPlainFile(named, 1024)).toString("utf8"));
  return (
    key ??
    misused(`name the file with the recovery key with --recovery-key, or set ${RECOVERY_KEY}_FILE`)
  );
}

/** What an export is and what its instance will have to be given again. */
function setupLines({
  instance,
  exportedAt,
  revision,
  digest,
  release,
  counts,
  needs,
  problems,
}: VerifiedSetup): string[] {
  const held = Object.entries(counts).map(([what, count]) => `${count} ${what}`);
  return [
    `The setup of ${instance} at revision ${revision}, replay from ${exportedAt} (${digest.slice(0, 12)})`,
    ...(release
      ? [
          `  release ${release.sequence} (${release.digest.slice(0, 12)})${release.pinned ? ", pinned" : ""}`,
        ]
      : []),
    `  holds ${held.join(", ")}`,
    ...needLines(needs),
    ...(problems.length > 0
      ? ["It cannot be restored here:", ...problems.map(({ message }) => `  - ${message}`)]
      : []),
  ];
}

const HELD = [
  "",
  "The instance is held: it asks, serves and answers nobody. Before it goes on,",
  "  - reconcile denials, revocations, erasures and blocks from the replay time, including earlier requests still in progress,",
  "  - see that nothing of the earlier installation runs any more,",
  "and then: instance setup resume --previous-stopped --restrictions-current --reason <why>",
];

const restoredLines = (restored: RestoredSetup): string[] => [
  ...setupLines(restored),
  ...(restored.installed
    ? [`Installed release ${restored.installed.sequence}.`]
    : [`No release is installed: ${restored.notInstalled}`]),
  ...restored.review.map((id) => `  review again: ${id}`),
  ...HELD,
];

const rekeyedLines = ({
  accounts,
  logins,
  identity,
  issuerKeys,
  unreadable,
}: Rekeyed): string[] => [
  "The instance has the new secrets key. Start the primary, then give it again:",
  ...accounts.map(
    (account) => `  instance credentials set ${account} --access same --reason <why>`,
  ),
  ...logins.map((account) => `  instance login ${account} --access same --reason <why>`),
  ...(accounts.length + logins.length === 0 ? ["  no credential or login was held"] : []),
  ...(identity
    ? ["Peers have to pin the new federation key before they accept this instance."]
    : []),
  ...(issuerKeys > 0 ? ["Contributors' tokens issued before no longer redeem."] : []),
  ...(unreadable ? [`No feed works yet: ${unreadable}.`] : []),
];

const SUBCOMMANDS = "export, verify, migrate, restore, rekey, hold, erased, lift, resume or status";

export async function runSetup(call: SetupCall, databaseUrl: string): Promise<number> {
  const { args, options, operations, who, say, decided, misused } = call;
  const [command, ...rest] = args;
  const file = async () => {
    const [path, ...more] = rest;
    if (path === undefined || more.length > 0) misused("name one setup export");
    return readPlainFile(path as string, MAX_FILE_BYTES);
  };
  switch (command) {
    case "export": {
      const { out } = options;
      if (out === undefined || rest.length > 0) misused("--out names the file to write");
      const key = await recoveryKey(call);
      const written = await operations.saveSetup(key, out as string, who());
      say(written, () => [
        `Wrote and verified the setup at revision ${written.revision} to ${out} (${written.bytes} bytes, ${written.digest.slice(0, 12)}).`,
        "Keep it away from this host, and its recovery key away from it.",
      ]);
      return 0;
    }
    case "verify": {
      const found = await operations.verifySetup(await recoveryKey(call), await file());
      say(found, () => setupLines(found));
      return found.problems.length > 0 ? 1 : 0;
    }
    case "migrate": {
      const decision = await operations.migrateSetup({
        ...who(),
        databaseUrl,
        file: await file(),
        recoveryKey: await recoveryKey(call),
      });
      say(decision, () => [
        "Schema and setup verified. Check service grants before restarting clients.",
      ]);
      return 0;
    }
    case "restore": {
      const restored = await operations.restoreSetup({
        ...who(),
        file: await file(),
        recoveryKey: await recoveryKey(call),
        databaseUrl,
        ...(options.bundle ? { bundle: await readBundleFile(options.bundle) } : {}),
        ...(options["without-sealed"] ? { withoutSealed: true } : {}),
      });
      say(restored, () => restoredLines(restored));
      return restored.installed ? 0 : 1;
    }
    case "rekey": {
      if (rest.length > 0) misused("instance setup rekey takes no argument");
      const decision = await operations.replaceKey({
        ...who(),
        discardSealed: options["discard-sealed"] === true,
      });
      const result = decision.result as Rekeyed;
      say(decision, () => rekeyedLines(result));
      return result.unreadable === undefined ? 0 : 1;
    }
    case "hold": {
      const { backup, "taken-at": taken } = options;
      const takenAt = taken === undefined ? undefined : new Date(taken);
      if (rest.length > 0) misused("instance setup hold takes no argument");
      if (takenAt !== undefined && Number.isNaN(takenAt.getTime())) {
        misused("--taken-at is an instant, as 2026-12-31T04:00:00Z");
      }
      const notice = await operations.hold({
        ...(backup === undefined ? {} : { backup }),
        ...(takenAt === undefined ? {} : { takenAt }),
      });
      say({ notice }, () => [
        notice ?? "The database belongs to no instance: there is nothing to hold.",
      ]);
      return 0;
    }
    case "erased": {
      if (rest.length === 0) misused("name the records by their ids");
      const decision = await operations.repeatErasures(rest, who());
      say(decision, () => [
        `Removed what is held here of ${rest.length} record(s) and keeps them out, at revision ${decision.revision}.`,
      ]);
      return 0;
    }
    case "lift": {
      const [id, ...more] = rest;
      if (id === undefined || more.length > 0) misused("name one record by its id");
      const decision = await operations.liftErasure(id as string, who());
      say({ decision }, () => [
        decision
          ? `Lifted at revision ${decision.revision}: it comes back with the next poll whose publisher still states it.`
          : "No erasure of it stands here.",
      ]);
      return decision ? 0 : 1;
    }
    case "resume": {
      const decision = await operations.resume({
        ...who(),
        previousStopped: options["previous-stopped"] === true,
        restrictionsCurrent: options["restrictions-current"] === true,
      });
      // It goes on whether or not this can be told now; `instance setup status` says it again.
      const status = await operations.status().catch(() => undefined);
      return decided(decision, status?.recovery ? productLines(status.recovery) : []);
    }
    case "status": {
      const { setup, recovery } = await operations.status();
      say({ setup, recovery }, () => recoveryLines({ setup, recovery }));
      return 0;
    }
    default:
      return misused(`instance setup takes ${SUBCOMMANDS}`);
  }
}
