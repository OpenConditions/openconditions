import { readdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  coreLog,
  expectedSchemaVersion,
  runMigrations,
  type SecretsKey,
  sealSecretsKeyCheck,
  verifySecretsKeyCheck,
} from "@openconditions/core/server";
import type postgres from "postgres";
import { knownCommit } from "../authority/known-commit.js";
import { SECRET_VARIABLES } from "../credentials/provisioned.js";
import type { InstanceContext, VouchedRelease } from "../instance/basis.js";
import { readBasis, resolveRelease, viewOf } from "../instance/basis.js";
import { commitPrepared } from "../instance/commit.js";
import type { Change } from "../instance/configuration.js";
import { type Actor, type Decision, recordDecision } from "../instance/decisions.js";
import { takeBundle } from "../instance/intake.js";
import { archiveDir } from "../pipeline/archive-build.js";
import { rawArchiveOptionsFromEnv } from "../raw/archive.js";
import type { Bundle } from "../releases/bundle.js";
import {
  readContents,
  readSections,
  SECTION_NAMES,
  type SectionName,
  type SetupContents,
  writeSection,
} from "./contents.js";
import { countsOf, rememberedSettings, type SetupCounts } from "./export.js";
import { openSetup, type SetupHeader, UnusableExport } from "./file.js";
import { recoveryTrial } from "./trial.js";

/** An export opened and found whole. */
interface OpenedSetup {
  header: SetupHeader;
  digest: string;
  contents: SetupContents;
}

async function open(recoveryKey: SecretsKey, file: Uint8Array): Promise<OpenedSetup> {
  const { contents, ...opened } = await openSetup(recoveryKey, file);
  const { schema } = opened.header;
  if (schema > expectedSchemaVersion().when) {
    throw new UnusableExport(
      "a newer version of the service made it: use an image at least as new as that one",
    );
  }
  const read = readContents(contents, schema);
  if (read === undefined) {
    throw new UnusableExport("it holds something this version of the service does not know");
  }
  return { ...opened, contents: read };
}

/** What a restored instance has to be given again, since no export can carry it. */
export interface SetupNeeds {
  /** Accounts to log in to. */
  logins: string[];
  /** Credentials the lost deployment provisioned, by name, that this one does not. */
  credentials: string[];
  /** Settings of the lost deployment that this one has otherwise or not at all. */
  settings: { name: string; was: string }[];
  /** The peers it exchanged with, whose configuration the federation service is given again. */
  peers: string[];
  /** Contributors' tokens that no longer redeem: what was spent of them is not known any more. */
  issuerKeys: number;
}

/** Why an export cannot be restored into this deployment. */
interface SetupProblem {
  code: "instance" | "secrets_key" | "release";
  message: string;
}

/** What an export is, and whether it could be restored here. Nothing is written to find out. */
export interface VerifiedSetup {
  instance: string;
  exportedAt: string;
  revision: number;
  digest: string;
  release?: SetupContents["release"];
  counts: SetupCounts;
  needs: SetupNeeds;
  /** What keeps it from being restored with this deployment's keys and image; empty when nothing does. */
  problems: SetupProblem[];
}

type Deployment = Pick<InstanceContext, "instanceId" | "secretsKey" | "env" | "image">;

function needsOf({ references, sections }: SetupContents, env: NodeJS.ProcessEnv): SetupNeeds {
  const settings = rememberedSettings(env);
  const [federation] = sections.federation;
  const peers = (federation?.["peers"] ?? []) as { instanceId?: string }[];
  return {
    logins: references.logins,
    credentials: references.deployment.filter((name) => !provisioned(name, env)),
    settings: Object.entries(references.settings).flatMap(([name, was]) =>
      settings[name] === was ? [] : [{ name, was }],
    ),
    peers: peers.flatMap(({ instanceId }) => instanceId ?? []),
    issuerKeys: references.issuerKeys.length,
  };
}

/** What of it the restored instance has not been given yet; undefined once nothing is left. */
export function stillNeeded(
  needs: SetupNeeds,
  env: NodeJS.ProcessEnv,
  loggedIn: (account: string) => boolean,
): SetupNeeds | undefined {
  const settings = rememberedSettings(env);
  const open: SetupNeeds = {
    ...needs,
    logins: needs.logins.filter((account) => !loggedIn(account)),
    credentials: needs.credentials.filter((name) => !provisioned(name, env)),
    settings: needs.settings.filter(({ name, was }) => settings[name] !== was),
  };
  const { issuerKeys: _, ...lists } = open;
  return Object.values(lists).some((list) => list.length > 0) ? open : undefined;
}

/** Opens the check value of the export with the key of this deployment. */
function opensWith({ sections }: SetupContents, key: SecretsKey): boolean {
  const [row] = sections.secretsKey;
  if (row === undefined) return false;
  const bytes = (name: string) => Buffer.from(row[name] as string, "base64");
  try {
    key.open(
      {
        ciphertext: bytes("value_ciphertext"),
        iv: bytes("value_iv"),
        tag: bytes("value_tag"),
      },
      { table: "secrets_key_check", column: "value", row: "1" },
    );
    return true;
  } catch {
    return false;
  }
}

function verified(deployment: Deployment, opened: OpenedSetup): VerifiedSetup {
  const { header, digest, contents } = opened;
  const { release } = contents;
  const problems: SetupProblem[] = [];
  if (header.instance !== deployment.instanceId) {
    problems.push({
      code: "instance",
      message: `it is the setup of ${header.instance}, and this deployment is ${deployment.instanceId}: a record's id names its instance for good`,
    });
  }
  if (!opensWith(contents, deployment.secretsKey)) {
    problems.push({
      code: "secrets_key",
      message:
        "its credentials and private keys were sealed with another secrets key: give this deployment the instance's own, or restore without them",
    });
  }
  if (release?.pinned && release.digest !== deployment.image?.digest) {
    problems.push({
      code: "release",
      message: `it is pinned to release ${release.sequence} (${release.digest.slice(0, 12)}), which this image does not carry: give its bundle as well`,
    });
  }
  return {
    instance: header.instance,
    exportedAt: header.exportedAt,
    revision: header.revision,
    digest,
    ...(release ? { release } : {}),
    counts: countsOf(contents),
    needs: needsOf(contents, deployment.env),
    problems,
  };
}

/** An authenticated file must still describe the installation being changed.
 * Blocks, trust and erasures can change without advancing the instance revision.
 */
export async function migrateSetup(
  ctx: InstanceContext,
  request: Pick<RestoreRequest, "databaseUrl" | "file" | "recoveryKey">,
  who: Actor,
): Promise<Decision> {
  const opened = await open(request.recoveryKey, request.file);
  const { revision, digest, instance, problems } = verified(ctx, opened);
  // A pinned release already in storage need not be bundled in the new image.
  const invalid = problems.find(({ code }) => code !== "release");
  if (invalid) throw new UnusableExport(invalid.message);
  let decision: Decision | undefined;
  await runMigrations(request.databaseUrl, async (tx, applied) => {
    const [lease] = await tx`
      SELECT 1 FROM conditions.ingest_role_lease
       WHERE released_at IS NULL AND expires_at > clock_timestamp() LIMIT 1`;
    if (lease) throw new Error("stop and drain all ingest roles before migrating");
    const [receipt] = await tx`
      SELECT 1 FROM conditions.instance_decision d
       WHERE d.action = 'setup-export' AND d.outcome = 'committed'
         AND d.base_revision = ${revision} AND d.review->>'digest' = ${digest}
         AND EXISTS (SELECT 1 FROM conditions.instance_identity WHERE instance_id = ${instance})
         AND EXISTS (SELECT 1 FROM conditions.instance_state WHERE revision = ${revision})`;
    if (!receipt)
      throw new UnusableExport("no current setup receipt for this installation: export again");
    // The tables are still as the version left behind has them, and the file is of that one.
    const kept = await readSections(tx, opened.header.schema);
    for (const name of SECTION_NAMES) {
      if (!isDeepStrictEqual(kept[name], opened.contents.sections[name])) {
        throw new UnusableExport(`the setup changed (${name}): export again before migrating`);
      }
    }
    decision = await recordDecision(tx, {
      ...who,
      action: "setup-migrate",
      baseRevision: revision,
      outcome: "committed",
      review: { digest },
      result: { applied },
    });
  });
  if (!decision) throw new Error("missing migration decision");
  return decision;
}

/** Opens an export and holds it against this deployment; it needs no database and changes nothing. */
export const verifySetup = async (
  deployment: Deployment,
  recoveryKey: SecretsKey,
  file: Uint8Array,
): Promise<VerifiedSetup> => verified(deployment, await open(recoveryKey, file));

export interface RestoreRequest {
  file: Uint8Array;
  recoveryKey: SecretsKey;
  /** The publisher's bundle with the release the instance ran, where the image has another. */
  bundle?: Bundle;
  /**
   * Leaves out everything sealed with the lost secrets key: every credential is
   * entered again, and peers have to be given this instance's new key.
   */
  withoutSealed?: boolean;
  /** The database by its address, whose schema is created where it has none. */
  databaseUrl: string;
}

export interface RestoredSetup extends VerifiedSetup {
  /** The installed release, once there is one. */
  installed?: { digest: string; sequence: number };
  /** Why none could be installed; the instance stays held until one is. */
  notInstalled?: string;
  /** Approvals that the installed release asks to be given again. */
  review: string[];
}

/** The tables a new schema already has rows in; the journal's is the epoch of this history, and no earlier one. */
const SEEDED = ["__drizzle_migrations", "event_publication", "federation_journal"];

/** Names the tables of the schema that hold anything; it has to be none. */
async function occupied(tx: postgres.TransactionSql): Promise<string[]> {
  const tables = await tx<{ name: string }[]>`
    SELECT c.relname AS name FROM pg_class c
     WHERE c.relnamespace = 'conditions'::regnamespace AND c.relkind IN ('r', 'p')
       AND NOT c.relispartition AND c.relname <> ALL(${SEEDED}::text[]) ORDER BY 1`;
  const found: string[] = [];
  for (const { name } of tables) {
    const rows = await tx`SELECT 1 FROM ${tx(`conditions.${name}`)} LIMIT 1`;
    if (rows.length > 0) found.push(name);
  }
  return found;
}

/** What a filesystem puts into a volume by itself. */
const OF_THE_VOLUME = new Set(["lost+found", ".snapshot", ".zfs"]);

/**
 * Throws unless every directory of this process is there and empty, or not
 * there at all. One that cannot be looked into may hold files of before the loss as well as
 * one that does: a wrong path, a file in its place or a volume of another user is refused.
 */
async function assertNoLeftovers(env: NodeJS.ProcessEnv): Promise<void> {
  const directories = [
    rawArchiveOptionsFromEnv(env).dir,
    archiveDir(env["OPENCONDITIONS_ARCHIVE_DIR"]),
  ];
  const taken: string[] = [];
  for (const directory of new Set(directories)) {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === "ENOENT") continue;
      throw new UnusableExport(
        `${directory} cannot be looked into (${code ?? (err as Error).message}), so it may hold files of before the loss: give an empty directory this process can read`,
      );
    }
    if (entries.some((name) => !OF_THE_VOLUME.has(name))) taken.push(directory);
  }
  if (taken.length > 0) {
    throw new UnusableExport(
      `${taken.join(" and ")} still hold files of before the loss, which no record accounts for any more: move them away and give empty ones`,
    );
  }
}

/** Sections that are of no use without the key they were sealed with. */
const SEALED: readonly SectionName[] = ["secretsKey", "credentials", "instanceKeys"];

/** The rows of a section as the new installation starts with them, `sealed` if under the same secrets key. */
function restored(
  name: SectionName,
  { sections }: SetupContents,
  sealed: boolean,
): SetupContents["sections"][SectionName] {
  const rows = sections[name];
  const advanced = (row: Record<string, unknown>, field: string) => (row[field] as number) + 1;
  if (name === "approvals") {
    // Work of the lost installation that is still on its way is under another generation.
    return rows.map((row) => ({
      ...row,
      generation: advanced(row, "generation"),
      // Why it served nothing can be told again only once it was read.
      blocked:
        row["review"] === null ? null : row["blocked"] === "unused" ? "unused" : "recovering",
    }));
  }
  // Another key recognises none of the values that were revoked: until the
  // operator says that these are others, whatever the deployment provides counts as them.
  if (name === "accounts" && !sealed) {
    return rows.map((row) => ({ ...row, revoked_digest: null }));
  }
  if (name === "origins") {
    return rows.map((row) => ({ ...row, generation: advanced(row, "generation") }));
  }
  return rows;
}

/**
 * Restores a setup into an empty database, as one owner and in one
 * transaction, and holds the instance: it neither asks, serves nor answers
 * anyone until it is resumed. What the export cannot know, since it happened
 * later, is for the operator to apply meanwhile. The database's history is a new
 * one: there are no cursors, journals or positions to go on from, and the
 * federation service begins an epoch of its own.
 *
 * Throws, with nothing written, unless the database and this process's
 * volumes are empty and the export is this instance's, whole and opened by its keys.
 */
export async function restoreSetup(
  ctx: InstanceContext,
  request: RestoreRequest,
  who: Actor,
): Promise<RestoredSetup> {
  const opened = await open(request.recoveryKey, request.file);
  const found = verified(ctx, opened);
  const { withoutSealed = false, bundle } = request;
  const release = opened.contents.release;
  const sealed = opensWith(opened.contents, ctx.secretsKey);
  const problems = found.problems.filter(
    ({ code }) =>
      !(withoutSealed && code === "secrets_key") && !(bundle !== undefined && code === "release"),
  );
  if (problems.length > 0) {
    throw new UnusableExport(problems.map(({ message }) => message).join("; "));
  }
  await assertNoLeftovers(ctx.env);
  await runMigrations(request.databaseUrl);
  await knownCommit(ctx.sql, async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('openconditions'), hashtext('restore'))`;
    const taken = await occupied(tx);
    if (taken.length > 0) {
      throw new UnusableExport(
        `the database is not empty (${taken.slice(0, 5).join(", ")}): a setup is restored into one that no service has used yet`,
      );
    }
    await tx`INSERT INTO conditions.instance_identity (instance_id) VALUES (${ctx.instanceId})`;
    for (const name of SECTION_NAMES) {
      if (!sealed && SEALED.includes(name)) continue;
      await writeSection(tx, name, restored(name, opened.contents, sealed));
    }
    const { revision, exportedAt } = opened.header;
    await tx`
      INSERT INTO conditions.instance_state (revision, restricted_revision, release_pinned, capacity)
      VALUES (${revision + 1}, ${revision + 1}, ${release?.pinned ?? false},
              ${tx.json(opened.contents.capacity)})`;
    await tx`
      INSERT INTO conditions.instance_recovery
        (export_digest, exported_at, exported_revision, report)
      VALUES (${opened.digest}, ${exportedAt}, ${revision}, ${tx.json({
        needs: found.needs,
        heavyVolume: opened.contents.references.heavyVolume,
        ...(release?.pinned ? { pin: { digest: release.digest, sequence: release.sequence } } : {}),
        sealed,
      } as never)})`;
    await recordDecision(tx, {
      ...who,
      action: "restore",
      baseRevision: revision,
      revision: revision + 1,
      outcome: "committed",
      review: { digest: opened.digest, exportedAt, sealed },
      result: { counts: found.counts },
    });
  });
  // From here on the instance is there, and held: what fails below is put right by its own commands.
  if (!sealed) await sealSecretsKeyCheck(ctx.sql, ctx.secretsKey);
  else await verifySecretsKeyCheck(ctx.sql, ctx.secretsKey);
  const installed = await install(ctx, release, bundle, who).catch((err: unknown) => {
    const notInstalled = err instanceof Error ? err.message : String(err);
    coreLog.error(`[ingest] the restored instance has no release yet: ${notInstalled}`);
    return { notInstalled };
  });
  const review = await ctx.sql<{ source_id: string }[]>`
    SELECT s.source_id FROM conditions.feed_setting s
      LEFT JOIN conditions.source_approval a USING (source_id)
     WHERE a.review IS NULL ORDER BY 1`;
  return {
    ...found,
    problems: [],
    ...("notInstalled" in installed ? installed : { installed }),
    review: review.map(({ source_id }) => source_id),
  };
}

/** Whether this process is given a credential by its deployment. */
function provisioned(name: string, env: NodeJS.ProcessEnv): boolean {
  const variable = SECRET_VARIABLES[name];
  return (
    variable !== undefined && Boolean(env[variable]?.trim() || env[`${variable}_FILE`]?.trim())
  );
}

/**
 * Installs the release the instance ran, or the image's where that one is not
 * pinned and not at hand: judged anew by this deployment's trust root and by
 * the withdrawals that came with the export.
 */
async function install(
  ctx: InstanceContext,
  release: SetupContents["release"],
  bundle: Bundle | undefined,
  who: Actor,
): Promise<{ digest: string; sequence: number }> {
  if (bundle !== undefined) await takeBundle(ctx, bundle, who);
  const wanted =
    release === undefined || (release.digest !== ctx.image?.digest && bundle === undefined)
      ? ctx.image?.digest
      : release.digest;
  if (!wanted) throw new Error("this image carries no release: import and apply a release");
  const target: VouchedRelease = await resolveRelease(ctx, wanted);
  const change: Change = {
    release: { digest: target.digest, pinned: release?.pinned ?? false },
  };
  const basis = await readBasis(ctx);
  const view = await viewOf(target, basis.configuration);
  const trial = await recoveryTrial(ctx, basis, view, change);
  await commitPrepared(
    ctx,
    basis,
    trial.held,
    {
      ...who,
      action: "restore",
      baseRevision: basis.revision.revision,
      review: { change, release: trial.held.preview.release },
      result: { waiting: trial.waiting, restricted: trial.held.preview.restricts },
    },
    undefined,
    trial.owners,
    trial.recheck,
  );
  return { digest: target.digest, sequence: target.manifest.sequence };
}
