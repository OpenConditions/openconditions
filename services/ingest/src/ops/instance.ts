import { Console } from "node:console";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import {
  INGEST_ROLES,
  resolveInstanceId,
  secretsKeyFromEnv,
  strictCredential,
  verifyInstanceId,
} from "@openconditions/core/server";
import { DATA_USES, type DataUse } from "@openconditions/ingest-framework";
import { parse as parseJsonc } from "jsonc-parser";
import postgres from "postgres";
import { DENIED_BY_DEFAULT, DenialRefused, denySources } from "../acquisition/deny.js";
import type { Capacity } from "../capacity/limits.js";
import { closeImporters } from "../importers/installed.js";
import { loginSnapshot, revokeCredentials } from "../instance/accounts.js";
import { readBasis } from "../instance/basis.js";
import {
  type Change,
  type ConfigurationFile,
  FEED_USES,
  type FeedChange,
  retainedIdsSchema,
  retaining,
} from "../instance/configuration.js";
import { openInstance } from "../instance/context.js";
import { type Actor, changedNothing, type Decision } from "../instance/decisions.js";
import type { Intake } from "../instance/intake.js";
import { InstanceOperations, StalePreview } from "../instance/operations.js";
import { PRESET_NAMES } from "../instance/presets.js";
import type { Preview } from "../instance/preview.js";
import { readPlainFile, sha256 } from "../releases/release.js";
import { holdUnnoted, unnotedRestore } from "../setup/database-mark.js";
import { type Ask, askTerminal, readPipe } from "./ask.js";
import { capacityLines } from "./capacity-text.js";
import { runSetup } from "./instance-setup.js";
import {
  accountLines,
  decisionLines,
  feedDetailLines,
  feedLine,
  previewLines,
  statusLines,
} from "./instance-text.js";

/** The limits a command line may declare, by the name it uses. */
const LIMITS = {
  database: "databaseBytes",
  maintenance: "maintenanceBytes",
  "peak-memory": "peakMemoryBytes",
  "peer-egress": "peerEgressPerDay",
  "cpu-ms": "cpuMsPerDay",
  reserve: "reserveBytes",
  "database-writes": "databaseWritesPerDay",
  "device-writes": "deviceWritesPerDay",
  "device-factor": "deviceWriteFactor",
  downloads: "downloadPerDay",
} as const satisfies Record<string, keyof Capacity>;

const USAGE = `usage: instance status
       instance check
       instance import <bundle>
       instance costs
       instance preview <change> [--costs]
       instance apply <change> --preview <token> --reason <text>
                      [--code-publisher <name> --code <digest>...]
                      [--accept-uncertain-cost]
                      [--accept-credential <account>=<host>]...
       instance decision <token>
       instance interrupt <token> --reason <text>
       instance pause <feed>... --reason <text>
       instance resume <feed>=<version>... --reason <text>
       instance deny [--use <use>]... <feed>... --reason <text>
       instance repair --reason <text>
       instance export
       instance preset <kind> [--area <w>,<s>,<e>,<n>]
       instance feeds [<feed>...]
       instance decisions [--last <n>]
       instance credentials [<account>...]
       instance credentials set <account> [--value <field>=<file>]... [--access same|changed] --reason <text>
       instance credentials revoke <account> --reason <text>
       instance login <account> [--access same|changed] --reason <text>
       instance login import <account> [--access same|changed] --reason <text>
       instance setup export --out <file> --recovery-key <file> --reason <text>
       instance setup verify <file> --recovery-key <file>
       instance setup migrate <file> --recovery-key <file> --reason <text>
       instance setup restore <file> --recovery-key <file> [--bundle <file>] [--without-sealed] --reason <text>
       instance setup rekey --discard-sealed --reason <text>
       instance setup hold [--backup <name>] [--taken-at <instant>]
       instance setup erased <record id>... --reason <text>
       instance setup lift <record id> --reason <text>
       instance setup resume --previous-stopped --restrictions-current --reason <text>
       instance setup status

A change is any of:
  --approve <feed>        select a feed and accept the terms the preview shows;
                          a pattern such as 'fi-*' stands for the feeds it matches
  --retained <feed>       approve one exact feed ID including its stored material
  --deselect <feed>       stop asking a feed's publisher; what is kept stays
  --role <feed>=<role>    have the ${INGEST_ROLES.join(" or the ")} process poll it
  --cadence <feed>.<endpoint>=<seconds>   ask less often; "default" goes back
  --per-minute <feed>=<n>                 send fewer requests a minute
  --no-raw <feed>         keep no raw files of it
  --outputs <feed>=<name>,...   keep only these parts of it; "all" keeps everything
  --uses <feed>=<use>,...       collect it for display, routing or both; "all" for either
  --limit <name>=<amount>       declare what the instance may take up, such as
                          database=200GB, or "none"; one of
                          ${Object.keys(LIMITS).join(", ")}
  --area <w>,<s>,<e>,<n>  what the instance is for; "none" takes it back
  --define <file>         define a feed of your own: {"domain", "region", "definition"}
  --undefine <feed>       remove one
  --release <which>       install "staged", "image", "previous", a sequence or a digest
  --downgrade             an older release is meant
  --pin, --unpin          keep the release when a newer image starts, or follow images
  --file <file>           make the configuration what an exported file says

A preview contacts nobody and changes nothing. It prints the token that applies
exactly what it shows, as long as nothing else changed meanwhile.
A preset (${PRESET_NAMES.join(", ")}) prints the configuration with its
choices written out for the feeds selected now: edit it, then preview it with --file.
A denial works whatever state the service and its importers are in, and so does
revoking credentials.

Credentials are entered as one set, which replaces the one before. Each value is
asked for without showing it, or read from the file --value names; "-" is the
standard input. Without a value, the deployment's own environment holds new ones.
Use --access same to keep the account and permissions, including credentials
supplied by the deployment. Use --access changed to require a fresh review.

A setup export holds what the instance was set up as, and nothing that was
collected. It is restored into an empty database, and the instance then held until
it is resumed. A database that was restored from a backup is held the same way:
"setup hold" does that before the services start, and they do it themselves where
they notice.

  --costs  show what each feed takes to run, not just all of them together
  --json   print the result as JSON
  --actor  who is acting, for the record; by default the user running this`;

export interface InstanceCommandDeps {
  env?: NodeJS.ProcessEnv;
  out: (line: string) => void;
  /** Diagnostics, kept off the output a script reads. */
  err: (line: string) => void;
  /** Opens the ingest database; tests pass theirs. */
  connect?: (url: string) => postgres.Sql;
  /** Asks whoever runs this; a secret answer is not shown. Default the terminal, or the first line of a pipe. */
  ask?: Ask;
  /** The transport of a login's requests; tests pass theirs. */
  fetch?: typeof fetch;
}

const list = { type: "string", multiple: true } as const;
const flag = { type: "boolean" } as const;
const one = { type: "string" } as const;
const OPTIONS = {
  approve: list,
  retained: list,
  deselect: list,
  role: list,
  cadence: list,
  "per-minute": list,
  "no-raw": list,
  outputs: list,
  uses: list,
  limit: list,
  area: one,
  define: list,
  undefine: list,
  release: one,
  downgrade: flag,
  pin: flag,
  unpin: flag,
  file: one,
  preview: one,
  "code-publisher": one,
  code: list,
  "accept-uncertain-cost": flag,
  "accept-credential": list,
  use: list,
  value: list,
  access: one,
  last: one,
  out: one,
  "recovery-key": one,
  bundle: one,
  "without-sealed": flag,
  "discard-sealed": flag,
  "previous-stopped": flag,
  "restrictions-current": flag,
  backup: one,
  "taken-at": one,
  reason: one,
  actor: one,
  costs: flag,
  json: flag,
  help: flag,
} as const;

const parse = (args: readonly string[]) =>
  parseArgs({ args: [...args], allowPositionals: true, strict: true, options: OPTIONS });
type Values = ReturnType<typeof parse>["values"];

/** What was asked for is not something the command can do; its message is for the operator. */
class UsageError extends Error {}

/** The options that make up a change, which an apply repeats as its preview had them. */
const CHANGE_OPTIONS = [
  "approve",
  "retained",
  "deselect",
  "role",
  "cadence",
  "per-minute",
  "no-raw",
  "outputs",
  "uses",
  "limit",
  "area",
  "define",
  "undefine",
  "release",
  "downgrade",
  "pin",
  "unpin",
  "file",
] as const;

/** `<left>=<value>`, split at the last sign. */
function assigned(option: string, given: string): [string, string] {
  const at = given.lastIndexOf("=");
  if (at <= 0 || at === given.length - 1) throw new UsageError(`--${option} takes <feed>=<value>`);
  return [given.slice(0, at), given.slice(at + 1)];
}

/** The hosts each account is accepted for. */
function hostsFrom(given: readonly string[]): Record<string, string[]> {
  const hosts = new Map<string, string[]>();
  for (const pair of given) {
    const [, account, host] = /^([a-z0-9-]+)=(.+)$/.exec(pair) ?? [];
    if (!account || !host) throw new UsageError("--accept-credential takes <account>=<host>");
    hosts.set(account, [...(hosts.get(account) ?? []), host]);
  }
  return Object.fromEntries(hosts);
}

function wholeNumber(option: string, value: string): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n === 0) {
    throw new UsageError(`--${option}: "${value}" is no positive whole number`);
  }
  return n;
}

const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Read once. A replay has to supply the original bytes even when no difference remains. */
async function changeFiles(values: Values) {
  const files = new Map<string, Buffer>();
  for (const path of [
    ...(values.file === undefined ? [] : [values.file]),
    ...(values.define ?? []),
  ]) {
    if (!files.has(path)) files.set(path, await readPlainFile(path, MAX_FILE_BYTES));
  }
  return files;
}

function readJson(path: string, files: ReadonlyMap<string, Buffer>): unknown {
  const bytes = files.get(path);
  if (!bytes) throw new UsageError(`missing file: ${path}`);
  const text = bytes.toString("utf8");
  const errors: Parameters<typeof parseJsonc>[1] = [];
  const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) throw new UsageError(`${path} is no JSON`);
  return value;
}

/** The ids a name stands for: itself, or the feeds a pattern matches today. */
function expand(names: readonly string[], offered: readonly string[]): string[] {
  return names.flatMap((name) => {
    if (!name.includes("*")) return [name];
    const parts = name.split("*").map((part) => part.replace(/[^a-z0-9-]/g, "\\$&"));
    const pattern = new RegExp(`^${parts.join(".*")}$`);
    const matches = offered.filter((id) => pattern.test(id)).sort();
    if (matches.length === 0) throw new UsageError(`"${name}" matches no feed of the catalogue`);
    return matches;
  });
}

const UNITS: Readonly<Record<string, number>> = {
  "": 1,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  KIB: 2 ** 10,
  MIB: 2 ** 20,
  GIB: 2 ** 30,
  TIB: 2 ** 40,
};

/** `200GB`, `1.5TiB` or plain bytes. */
function amountOf(option: string, value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i.exec(value);
  const unit = UNITS[match?.[2]?.toUpperCase() ?? "?"];
  if (match === null || unit === undefined) {
    throw new UsageError(`--${option}: "${value}" is no amount such as 200GB`);
  }
  return Math.round(Number(match[1]) * unit);
}

function capacityFrom(values: Values): NonNullable<Change["capacity"]> {
  const limits = (values.limit ?? []).map((given) => {
    const [name, value] = assigned("limit", given);
    const key = LIMITS[name as keyof typeof LIMITS];
    if (key === undefined) {
      throw new UsageError(`--limit: "${name}" is none of ${Object.keys(LIMITS).join(", ")}`);
    }
    if (value === "none") return [key, null];
    if (key === "cpuMsPerDay") return [key, wholeNumber("limit", value)];
    return [key, key === "deviceWriteFactor" ? Number(value) : amountOf("limit", value)];
  });
  const area =
    values.area === undefined
      ? []
      : [["area", values.area === "none" ? null : values.area.split(",").map(Number)]];
  return Object.fromEntries([...limits, ...area]);
}

/** The change a command line describes, and the options that say the same without a pattern. */
async function changeFrom(
  values: Values,
  ctx: Awaited<ReturnType<typeof openInstance>>,
  operations: InstanceOperations,
  files: ReadonlyMap<string, Buffer>,
): Promise<{ change: Change; options: string[] }> {
  const basis = await readBasis(ctx);
  const offered = basis.installed?.catalog.feeds.map(({ id }) => id) ?? [];
  const base: Change =
    values.file === undefined
      ? {}
      : await operations.changeOf(readJson(values.file, files) as ConfigurationFile);
  const feeds: Record<string, FeedChange | null> = { ...base.feeds };
  const set = (id: string, part: FeedChange) => {
    // Settings alone accept no terms: an approval that ended stays ended.
    const known = feeds[id] ?? { approve: false as const };
    feeds[id] = { ...known, ...part };
  };
  const approve = expand(values.approve ?? [], offered);
  const retained = values.retained ?? [];
  for (const id of [...approve, ...(values.file === undefined ? retained : [])]) {
    const { approve: _, ...known } = feeds[id] ?? {};
    feeds[id] = known;
  }
  for (const given of values.role ?? []) {
    const [id, role] = assigned("role", given);
    const known = INGEST_ROLES.find((name) => name === role);
    if (known === undefined) throw new UsageError(`--role: "${role}" is no process role`);
    set(id, { role: known });
  }
  for (const given of values.cadence ?? []) {
    const [endpoint, value] = assigned("cadence", given);
    const [id, role, ...rest] = endpoint.split(".");
    if (!id || !role || rest.length > 0) {
      throw new UsageError("--cadence takes <feed>.<endpoint>=<seconds>");
    }
    const sec = value === "default" ? null : wholeNumber("cadence", value);
    set(id, { cadence: { ...feeds[id]?.cadence, [role]: sec } });
  }
  const limited = (id: string, part: NonNullable<FeedChange["options"]>) => {
    const standing = basis.configuration.feeds.get(id)?.options;
    const options = { ...standing, ...feeds[id]?.options, ...part };
    // What is set to nothing goes back to what the catalogue says.
    const given = Object.entries(options).filter(([, value]) => value !== undefined);
    set(id, { options: Object.fromEntries(given) });
  };
  const names = (value: string) => (value === "all" ? undefined : value.split(","));
  for (const given of values["per-minute"] ?? []) {
    const [id, value] = assigned("per-minute", given);
    limited(id, { perMinute: wholeNumber("per-minute", value) });
  }
  for (const id of values["no-raw"] ?? []) limited(id, { keepRaw: false });
  for (const given of values.outputs ?? []) {
    const [pattern, value] = assigned("outputs", given);
    for (const id of expand([pattern], offered)) limited(id, { outputs: names(value) });
  }
  for (const given of values.uses ?? []) {
    const [pattern, value] = assigned("uses", given);
    const uses = names(value)?.map((name) => {
      const known = FEED_USES.find((use) => use === name);
      if (known === undefined)
        throw new UsageError(
          `--uses: a feed is collected for ${FEED_USES.join(" or ")}, not "${name}"`,
        );
      return known;
    });
    for (const id of expand([pattern], offered)) limited(id, { uses });
  }
  const capacity = { ...base.capacity, ...capacityFrom(values) };
  for (const id of values.deselect ?? []) feeds[id] = null;

  const local: NonNullable<Change["local"]> = { ...base.local };
  for (const path of values.define ?? []) {
    const feed = readJson(path, files) as NonNullable<NonNullable<Change["local"]>[string]>;
    local[operations.localId(feed)] = feed;
  }
  for (const id of values.undefine ?? []) local[id] = null;

  const digest =
    values.release === undefined ? undefined : await releaseNamed(values.release, operations);
  if (values.pin && values.unpin) throw new UsageError("--pin and --unpin contradict each other");
  const release = {
    ...base.release,
    ...(digest === undefined ? {} : { digest }),
    ...(values.pin || values.unpin ? { pinned: values.pin === true } : {}),
    ...(values.downgrade ? { downgrade: true as const } : {}),
  };
  const change: Change = {
    ...(Object.keys(release).length > 0 ? { release } : {}),
    ...(Object.keys(feeds).length > 0 ? { feeds } : {}),
    ...(Object.keys(local).length > 0 ? { local } : {}),
    ...(Object.keys(capacity).length > 0 ? { capacity } : {}),
  };
  if (Object.keys(change).length === 0) throw new UsageError("name a change");
  const explicit: Values = { ...values, approve, retained, ...(digest ? { release: digest } : {}) };
  return { change: retaining(change, retained), options: optionsOf(explicit) };
}

const quoted = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

function optionsOf(values: Values): string[] {
  return CHANGE_OPTIONS.flatMap((name) => {
    const value = values[name];
    if (value === undefined || value === false) return [];
    if (value === true) return [`--${name}`];
    return (Array.isArray(value) ? value : [value]).map((entry) => `--${name} ${quoted(entry)}`);
  });
}

/** The digest of a release as an operator names it. */
async function releaseNamed(name: string, operations: InstanceOperations): Promise<string> {
  if (/^[0-9a-f]{64}$/.test(name)) return name;
  const { staged, image, previous, release } = await operations.status();
  if (name === "image" && image) return image.digest;
  if (name === "staged" && staged) return staged.digest;
  if (name === "previous" && previous) return previous.digest;
  const held = [staged, previous, release, image].find(
    (known) => known !== undefined && String(known.sequence) === name,
  );
  if (held === undefined) {
    throw new UsageError(`no release ${name} is held here: check for one, or import its bundle`);
  }
  return held.digest;
}

/** What names a preview on a command line: its revision and its digest. */
const tokenOf = ({ revision, digest }: Preview) => `${revision}.${digest}`;

function expectedFrom(token: string): { revision: number; digest: string } {
  const match = /^(\d+)\.([0-9a-f]{64})$/.exec(token);
  if (match === null) throw new UsageError("--preview takes the token a preview printed");
  return { revision: Number(match[1]), digest: match[2] as string };
}

/** Whoever runs this, as the record calls them. */
function actorOf(values: Values): Actor {
  const name = values.actor ?? userInfo().username;
  const reason = values.reason?.trim();
  if (!reason) throw new UsageError("--reason says why, for the record");
  return { actor: `cli:${name}`, reason };
}

const anonymous = (values: Values): Actor => ({
  actor: `cli:${values.actor ?? userInfo().username}`,
  reason: values.reason?.trim() ?? "",
});

function verdictLines(decision: Decision): string[] {
  const result = decision.result as {
    blockers?: { message: string; remedy: string }[];
    waiting?: string[];
    unreadable?: string;
  };
  const { feeds = [] } = decision.review as {
    feeds?: { id: string; actions: string[]; held?: object }[];
  };
  const verdict = {
    committed: `Committed at revision ${decision.revision}.`,
    restricted: `Only what it takes away is in force, at revision ${decision.revision}.`,
    refused: "Refused; nothing changed.",
  }[decision.outcome];
  if (changedNothing(decision)) return ["Nothing changed: it was so already."];
  return [
    verdict,
    ...(result.blockers ?? []).flatMap(({ message, remedy }) => [
      `  - ${message}`,
      `    ${remedy}`,
    ]),
    ...(result.unreadable
      ? [`The installed release still cannot be read: ${result.unreadable}.`]
      : []),
    ...(result.waiting?.length
      ? [
          `The ${result.waiting.join(" and ")} process does not run: it tries its part when it starts.`,
        ]
      : []),
    ...(decision.outcome === "committed"
      ? feeds
          .filter(({ actions }) => actions.includes("wait"))
          .map(({ id, held }) =>
            held
              ? `${id} is not approved: uses of it are held back. See instance feeds ${id}, and review it with --retained ${id} if your evidence covers what is stored.`
              : `${id} is not approved: it waits for a review.`,
          )
      : []),
    ...(decision.outcome === "committed"
      ? ["The processes at work take it up within seconds; see instance status."]
      : []),
  ];
}

function intakeLines(intake: Intake): string[] {
  const newest = intake.offered[0];
  return [
    `${intake.publisher}: ${intake.offered.length} release(s) on offer, current until ${intake.currentUntil}`,
    ...(newest ? [`The newest is ${newest.sequence} (${newest.digest.slice(0, 12)}).`] : []),
    ...(intake.release
      ? [
          `Release ${intake.release.sequence} is held here and not installed. Preview it with:`,
          "  instance preview --release staged",
        ]
      : []),
    ...(intake.decision ? [`Withdrawal committed at revision ${intake.decision.revision}.`] : []),
    ...(intake.stagingFailure === "unknown"
      ? ["Staging could not be confirmed. Check the staged release before retrying."]
      : intake.stagingFailure
        ? [
            `The release could not be staged. Check ${intake.stagingFailure === "storage" ? "storage" : "the bundle contents"} and try again.`,
          ]
        : []),
    ...(intake.unsupported
      ? [`This version of the service cannot run it: ${intake.unsupported}`]
      : []),
    ...(intake.withdrawn.length > 0
      ? [`Withdrawn by the publisher: ${intake.withdrawn.map((d) => d.slice(0, 12)).join(", ")}`]
      : []),
    ...(intake.blocked.length > 0
      ? [`Not polled any more, since their importer was withdrawn: ${intake.blocked.join(", ")}`]
      : []),
  ];
}

const connectDefault = (url: string) =>
  postgres(url, { max: 1, onnotice: () => {}, connect_timeout: 30 });

/** Runs one command and returns its exit code: 1 when it was refused, 2 for a command it does not know. */
export async function runInstanceCommand(
  args: readonly string[],
  deps: InstanceCommandDeps,
): Promise<number> {
  const env = deps.env ?? process.env;
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(args);
  } catch (error) {
    deps.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.help || command === undefined) {
    (values.help ? deps.out : deps.err)(USAGE);
    return values.help ? 0 : 2;
  }
  const url = strictCredential(env, "DATABASE_URL");
  if (url === undefined) {
    deps.err("DATABASE_URL is not set: the instance's configuration lies in the ingest database");
    return 2;
  }
  const sql = (deps.connect ?? connectDefault)(url);
  try {
    return await dispatch({ command, rest, values, sql, url, env, deps });
  } catch (error) {
    if (error instanceof UsageError) {
      deps.err(`${error.message}\nSee instance --help.`);
      return 2;
    }
    deps.err(error instanceof Error ? error.message : String(error));
    if (error instanceof StalePreview) deps.err("Nothing was changed by this request.");
    return 1;
  } finally {
    await sql.end();
  }
}

interface Invocation {
  command: string;
  rest: string[];
  values: Values;
  sql: postgres.Sql;
  url: string;
  env: NodeJS.ProcessEnv;
  deps: InstanceCommandDeps;
}

async function dispatch(call: Invocation): Promise<number> {
  const { command, rest, values, sql, url, env, deps } = call;
  if (
    values.retained &&
    (rest.length ||
      !["preview", "apply"].includes(command) ||
      !retainedIdsSchema.safeParse(values.retained).success ||
      values.deselect?.includes(values.retained[0] ?? ""))
  ) {
    throw new UsageError("--retained takes one exact feed ID to approve, once");
  }
  const instanceId = resolveInstanceId(env);
  // Before anything a denial does not need: a release, a reader or a key that may be broken.
  if (command === "deny") return deny(call, instanceId);
  if (command === "credentials" && rest[0] === "revoke") return revoke(call, instanceId);

  // Verify needs no database, restore needs an empty one, and migrate verifies
  // ownership on its exclusive connection. Leave this command's pool unopened.
  const unowned =
    command === "setup" && (rest[0] === "verify" || rest[0] === "restore" || rest[0] === "migrate");
  if (!unowned && (await verifyInstanceId(sql, instanceId)) !== "match") {
    throw new Error("the database belongs to no instance yet: start the primary once");
  }
  // Whoever holds the instance says what it was restored from better than its marks do.
  const holds = command === "setup" && rest[0] === "hold";
  const unnoted = unowned || holds ? undefined : await unnotedRestore(sql, instanceId, env);
  if (unnoted !== undefined) await holdUnnoted(sql, unnoted);
  const opened = await openInstance(sql, instanceId, secretsKeyFromEnv(env), env);
  const ctx = { ...opened, ...(deps.fetch ? { fetch: deps.fetch } : {}) };
  const operations = new InstanceOperations(ctx);
  const say = (value: unknown, lines: () => string[]) =>
    deps.out(values.json ? JSON.stringify(value, null, 2) : lines().join("\n").trimEnd());
  const decided = (decision: Decision, more: readonly string[] = []) => {
    say(decision, () => [...verdictLines(decision), ...more]);
    const { unreadable } = decision.result as { unreadable?: string };
    return decision.outcome === "committed" && unreadable === undefined ? 0 : 1;
  };
  const named = (ids: readonly string[]) => {
    if (ids.length === 0) throw new UsageError("name the feeds");
    return ids;
  };
  switch (command) {
    case "status": {
      const status = await operations.status();
      say(status, () => statusLines(status));
      return 0;
    }
    case "check":
    case "import": {
      if (command === "import" && rest.length !== 1) throw new UsageError("name one bundle file");
      const who = anonymous(values);
      const intake = await (command === "check"
        ? operations.check(who)
        : operations.import(rest[0] as string, who));
      say(intake, () => intakeLines(intake));
      return intake.unsupported || intake.stagingFailure ? 1 : 0;
    }
    case "preview": {
      const { change, options } = await changeFrom(
        values,
        ctx,
        operations,
        await changeFiles(values),
      );
      const preview = await operations.preview(change);
      const token = tokenOf(preview);
      say({ token, ...preview }, () => [
        ...previewLines(preview, { feeds: values.costs === true }),
        ...(preview.blockers.length > 0 || preview.unchanged
          ? []
          : applyLines(preview, token, options)),
      ]);
      return preview.blockers.length > 0 ? 1 : 0;
    }
    case "costs": {
      const costs = await operations.costs();
      const { capacity } = costs;
      say(costs, () =>
        capacity?.feeds.length
          ? capacityLines(capacity, { feeds: true })
          : ["No feed is approved: nothing is asked and nothing is written."],
      );
      return 0;
    }
    case "apply": {
      if (values.preview === undefined)
        throw new UsageError("--preview takes the token a preview printed");
      const expected = expectedFrom(values.preview);
      const who = actorOf(values);
      const files = await changeFiles(values);
      if (values.code && !values["code-publisher"])
        throw new UsageError("--code needs --code-publisher");
      const publisher = values["code-publisher"];
      return decided(
        await operations.apply({
          ...who,
          resolve: async () => (await changeFrom(values, ctx, operations, files)).change,
          intent: {
            cli: optionsOf(values),
            files: [...files.values()].map((bytes) => sha256(bytes)),
          },
          expected,
          ...(publisher === undefined ? {} : { code: { publisher, digests: values.code ?? [] } }),
          ...(values["accept-uncertain-cost"] ? { uncertainCost: true as const } : {}),
          ...(values["accept-credential"]
            ? { credentialHosts: hostsFrom(values["accept-credential"]) }
            : {}),
        }),
      );
    }
    case "interrupt": {
      if (rest.length !== 1) throw new UsageError("interrupt takes one preview token");
      const interrupted = await operations.interrupt(expectedFrom(rest[0] ?? ""), actorOf(values));
      say(interrupted, () => verdictLines(interrupted));
      return 0;
    }
    case "decision": {
      const found = await operations.decision(expectedFrom(rest[0] ?? "").digest);
      if (found !== undefined) return decided(found);
      deps.err("No decision was made on this preview: nothing of it is in force.");
      return 1;
    }
    case "pause":
      return decided(await operations.pause(named(rest), actorOf(values)));
    case "resume":
      return decided(
        await operations.resumeFeeds(
          named(rest).map((arg) => {
            const match = /^([a-z0-9-]+)=(\d+\.\d+)$/.exec(arg);
            if (!match?.[1] || !match[2])
              throw new UsageError("resume takes <feed>=<version> from instance feeds <feed>");
            return { id: match[1], version: match[2] };
          }),
          actorOf(values),
        ),
      );
    case "repair":
      return decided(await operations.repair(actorOf(values)));
    case "export":
      deps.out(JSON.stringify(await operations.export(), null, 2));
      return 0;
    case "preset": {
      const kind = PRESET_NAMES.find((name) => name === rest[0]);
      if (kind === undefined || rest.length !== 1) {
        throw new UsageError(`preset takes one of ${PRESET_NAMES.join(", ")}`);
      }
      const { area } = capacityFrom(values);
      deps.out(JSON.stringify(await operations.preset(kind, area ?? undefined), null, 2));
      return 0;
    }
    case "feeds": {
      if (rest.length === 0) {
        const feeds = await operations.feeds();
        say(feeds, () => feeds.map(feedLine));
        return 0;
      }
      const details = await Promise.all(rest.map((id) => operations.feed(id)));
      const unknown = rest.find((_, i) => details[i] === undefined);
      if (unknown !== undefined) throw new UsageError(`there is no feed ${unknown}`);
      const known = details.flatMap((detail) => detail ?? []);
      say(known, () => known.flatMap((detail) => [...feedDetailLines(detail), ""]));
      return 0;
    }
    case "decisions": {
      const limit = values.last === undefined ? 20 : wholeNumber("last", values.last);
      const decisions = await operations.decisions(limit);
      say(decisions, () => decisions.flatMap(decisionLines));
      return 0;
    }
    case "setup":
      return runSetup(
        {
          args: rest,
          options: values,
          env,
          operations,
          who: () => actorOf(values),
          say,
          decided,
          misused: (message) => {
            throw new UsageError(message);
          },
        },
        url,
      );
    case "credentials":
      return credentials(call, operations, { say, decided });
    case "login": {
      const importing = rest[0] === "import" && rest.length === 2;
      const account = importing ? rest[1] : rest.length === 1 ? rest[0] : undefined;
      if (account === undefined) throw new UsageError("name one account");
      const who = actorOf(values);
      const access = accessFrom(values);
      const ask = deps.ask ?? askTerminal;
      if (importing) {
        const pending = await loginSnapshot(ctx, account);
        const refreshToken = (await ask("Refresh token: ", { secret: true })).trim();
        return decided(
          await operations.importGrant({ ...who, account, refreshToken, ...access }, pending),
        );
      }
      const { url, login } = await operations.beginLogin(account);
      deps.err("Open this address, log in, and paste the authorization code it shows:");
      deps.err(url);
      const answer = await ask("Authorization code: ", { secret: false });
      return decided(await operations.completeLogin({ ...who, account, login, answer, ...access }));
    }
    default:
      throw new UsageError(`there is no command "${command}"`);
  }
}

interface Answering {
  say: (value: unknown, lines: () => string[]) => void;
  decided: (decision: Decision) => number;
}

function accessFrom({ access }: Values): { access?: "same" | "changed" } {
  if (access === undefined) return {};
  if (access !== "same" && access !== "changed") {
    throw new UsageError("--access is same or changed");
  }
  return { access };
}

const MAX_SECRET_BYTES = 64 * 1024;

/** The accounts and what is held for them, or a new set of one of them. */
async function credentials(
  { rest, values, deps }: Invocation,
  operations: InstanceOperations,
  { say, decided }: Answering,
): Promise<number> {
  const accounts = await operations.accounts();
  if (rest[0] !== "set") {
    const unknown = rest.find((name) => !accounts.some(({ account }) => account === name));
    if (unknown !== undefined) {
      throw new UsageError(`no feed of the installed release goes by an account ${unknown}`);
    }
    const shown = accounts.filter(({ account }) => rest.length === 0 || rest.includes(account));
    say(shown, () => accountLines(shown));
    return 0;
  }
  const [, account, ...more] = rest;
  const known = accounts.find((entry) => entry.account === account);
  if (account === undefined || more.length > 0) throw new UsageError("name one account");
  const who = actorOf(values);
  const ask = deps.ask ?? askTerminal;
  const given: Record<string, string> = {};
  for (const assignment of values.value ?? []) {
    const at = assignment.indexOf("=");
    if (at <= 0) throw new UsageError("--value takes <field>=<file>");
    const [field, path] = [assignment.slice(0, at), assignment.slice(at + 1)];
    given[field] =
      path === "-"
        ? await (deps.ask ? deps.ask(`${field}: `, { secret: true }) : readPipe())
        : (await readPlainFile(path, MAX_SECRET_BYTES)).toString("utf8");
  }
  // One that the deployment provisions has nothing to enter: this says that it holds new ones.
  if (values.value === undefined && known !== undefined && known.authority !== "deployment") {
    if (deps.ask === undefined && !process.stdin.isTTY && known.fields.length > 1) {
      throw new UsageError("without a terminal, name the file of each credential with --value");
    }
    for (const { field, title, optional } of known.fields) {
      const value = await ask(`${title}${optional ? " (optional)" : ""}: `, { secret: true });
      if (value.trim() !== "") given[field] = value;
    }
  }
  return decided(
    await operations.setCredentials({
      ...who,
      account,
      // Asked about as it was when the command began, which may be a while ago.
      ...(known ? { seen: { version: known.version, identity: known.identity } } : {}),
      ...(Object.keys(given).length > 0 ? { values: given } : {}),
      ...accessFrom(values),
    }),
  );
}

async function revoke({ rest, values, sql, env, deps }: Invocation, instanceId: string) {
  const [, account, ...more] = rest;
  if (account === undefined || more.length > 0) throw new UsageError("name one account");
  const ctx = { sql, instanceId, secretsKey: secretsKeyFromEnv(env), env };
  const decision = await revokeCredentials(ctx, account, actorOf(values));
  const { stopped } = decision.result as { stopped: string[] };
  if (values.json) deps.out(JSON.stringify(decision, null, 2));
  else {
    deps.out(`Revoked the credentials of ${account} at revision ${decision.revision}.`);
    if (stopped.length > 0) deps.out(`Nothing more is asked for ${stopped.join(", ")}.`);
    deps.out("Take them back at the provider as well: what it accepts is not decided here.");
  }
  return 0;
}

function applyLines(
  { release, capacity, feeds }: Preview,
  token: string,
  options: readonly string[],
): string[] {
  const code = release?.code ?? [];
  const publisher = release?.to.publisher ?? "";
  const hosts = new Set(
    feeds
      .filter(({ actions }) => actions.includes("approve"))
      .flatMap(({ sends = [] }) =>
        sends.flatMap(({ account, elsewhere = [] }) =>
          elsewhere.map((host) => `${account}=${host}`),
        ),
      ),
  );
  return [
    ...(code.length > 0
      ? [
          `This runs ${code.length} new importer(s) of ${publisher} that this image does not carry.`,
          "Approve them only if you trust that publisher.",
          "",
        ]
      : []),
    ...(hosts.size > 0
      ? [
          "This sends credentials to hosts that no feed of the release takes them to.",
          "Accept them only if you trust each host with the account.",
          "",
        ]
      : []),
    "If you accept all of this, apply exactly it with:",
    `  instance apply ${[
      ...options,
      `--preview ${token}`,
      ...(code.length > 0
        ? [`--code-publisher ${quoted(publisher)}`, ...code.map(({ digest }) => `--code ${digest}`)]
        : []),
      ...(capacity?.uncertain.length ? ["--accept-uncertain-cost"] : []),
      ...[...hosts].map((pair) => `--accept-credential ${quoted(pair)}`),
      '--reason "<why>"',
    ].join(" \\\n    ")}`,
  ];
}

async function deny(
  { rest: ids, values, sql, deps }: Invocation,
  instanceId: string,
): Promise<number> {
  const uses = values.use ?? DENIED_BY_DEFAULT;
  const unknown = uses.find((use) => !(DATA_USES as readonly string[]).includes(use));
  if (ids.length === 0) throw new UsageError("name the feeds to deny");
  if (unknown !== undefined) {
    throw new UsageError(`"${unknown}" is no use of data: ${DATA_USES.join(", ")}`);
  }
  try {
    const denial = await denySources(sql, instanceId, {
      ids,
      uses: uses as readonly DataUse[],
      ...actorOf(values),
    });
    const { denied, unchanged, revision } = denial;
    const purges = await sql<{ source_id: string; role: string }[]>`
      SELECT source_id, role FROM conditions.raw_purge
       WHERE completed_at IS NULL AND source_id = ANY(${[...denied, ...unchanged]}::text[])
       ORDER BY source_id, role`;
    if (values.json) deps.out(JSON.stringify(denial, null, 2));
    else {
      if (denied.length > 0) {
        deps.out(`Denied ${uses.join(", ")} at revision ${revision}: ${denied.join(", ")}`);
      }
      if (unchanged.length > 0) deps.out(`Already denied: ${unchanged.join(", ")}`);
      for (const { source_id, role } of purges) {
        deps.out(
          `Raw files of ${source_id} are still to be deleted on the ${role} process's volume`,
        );
      }
    }
    return 0;
  } catch (error) {
    if (error instanceof DenialRefused || error instanceof UsageError) throw error;
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The denial could not be confirmed: ${why}\n` +
        "Stop ingest, the public API and federation until it can.",
    );
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // The result alone goes to stdout: what the service logs goes with the diagnostics.
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  runInstanceCommand(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  })
    .then(
      (code) => {
        process.exitCode = code;
      },
      (error) => {
        process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
        process.exitCode = 1;
      },
    )
    .finally(() => closeImporters());
}
