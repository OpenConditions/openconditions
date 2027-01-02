import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import {
  expectedSchemaVersion,
  type SecretsKey,
  verifyInstanceId,
  verifySecretsKeyCheck,
} from "@openconditions/core/server";
import { readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { SECRET_VARIABLES } from "../credentials/provisioned.js";
import type { InstanceContext } from "../instance/basis.js";
import { type Actor, recordDecision } from "../instance/decisions.js";
import { readPlainFile, sha256 } from "../releases/release.js";
import { heldReleases } from "../releases/store.js";
import {
  readContents,
  readSections,
  SECTION_NAMES,
  type SectionName,
  type SetupContents,
} from "./contents.js";
import { MAX_FILE_BYTES, openSetup, sameKey, sealSetup, UnusableExport } from "./file.js";

/**
 * The settings of a deployment that say what an instance's data means or whom
 * it credits. They stay the deployment's; an export remembers them so that a new one can
 * be held against them.
 */
const REMEMBERED_SETTINGS = [
  "SEGMENT_REGIONS",
  "SEGMENT_HIGHWAY_CLASSES",
  "TRAVEL_TIME_ROUTING",
  "OPENCONDITIONS_EVENT_CLASSES",
  "OPENCONDITIONS_CROWD_LICENSE",
  "OPENCONDITIONS_CROWD_SOURCE_URI",
  "OPENCONDITIONS_JMA_EGRESS_ID",
  "OPENCONDITIONS_JMA_WARNING_COVERAGE",
  "OPENCONDITIONS_HISTORY_DAYS",
  "OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS",
] as const;

/** Which of them, and with what value, an environment sets. */
export const rememberedSettings = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    REMEMBERED_SETTINGS.flatMap((name) => {
      const value = env[name]?.trim();
      return value ? [[name, value]] : [];
    }),
  );

/**
 * How long a transaction of a service with a role of its own can be at work on a
 * decision: an erasure takes several statements, each of which ends after 30
 * seconds in both services. Too early a time only has the operator check more.
 */
const LONGEST_ELSEWHERE_SEC = 15 * 60;

/** How much of each thing an export holds: the numbers say what it grows with. */
export type SetupCounts = Partial<Record<SectionName, number>>;

export const countsOf = ({ sections }: SetupContents): SetupCounts =>
  Object.fromEntries(
    SECTION_NAMES.flatMap((name) =>
      sections[name].length > 0 ? [[name, sections[name].length]] : [],
    ),
  );

export interface ExportedSetup {
  /** The file, for a place apart from this host and from its recovery key. */
  file: Buffer;
  digest: string;
  exportedAt: string;
  revision: number;
  counts: SetupCounts;
}

async function readReferences(tx: postgres.TransactionSql, env: NodeJS.ProcessEnv) {
  const logins = await tx<{ name: string }[]>`
    SELECT grant_key AS name FROM conditions.oauth_grant ORDER BY 1`;
  const issuers = await tx<{ name: string }[]>`
    SELECT key_id AS name FROM conditions.issuer_key WHERE not_after > now() ORDER BY 1`;
  const [worker] = await tx<{ volume: boolean }[]>`SELECT conditions.has_heavy_volume() AS volume`;
  const provisioned = Object.entries(SECRET_VARIABLES).filter(
    ([, variable]) => env[variable]?.trim() || env[`${variable}_FILE`]?.trim(),
  );
  return {
    logins: logins.map(({ name }) => name),
    deployment: provisioned.map(([name]) => name),
    issuerKeys: issuers.map(({ name }) => name),
    settings: rememberedSettings(env),
    heavyVolume: worker?.volume === true,
  };
}

/**
 * Writes down what the instance was set up as, sealed under a recovery key:
 * operator choices, identities and the evidence of everything taken away, all
 * read at one revision. Sealed values are copied as they are, so the file alone,
 * with its key, still opens none of them. Nothing of it grows with what feeds send.
 */
export async function exportSetup(
  ctx: InstanceContext,
  recoveryKey: SecretsKey,
): Promise<ExportedSetup> {
  if (sameKey(recoveryKey, ctx.secretsKey)) {
    throw new UnusableExport(
      "the recovery key is the instance's secrets key: whoever has the one file would have all of it",
    );
  }
  if ((await verifyInstanceId(ctx.sql, ctx.instanceId)) !== "match") {
    throw new UnusableExport("the database belongs to no instance yet: there is nothing to export");
  }
  // A key that opens nothing here would make an export nobody can use.
  if ((await verifySecretsKeyCheck(ctx.sql, ctx.secretsKey)) !== "match") {
    throw new UnusableExport("the secrets key is not sealed yet: start the primary once");
  }
  // Sample before taking the snapshot. Include transactions already in progress:
  // their decision times can precede both the snapshot and their commits. Of another
  // role's session PostgreSQL tells nobody else since when it is at work, so the
  // longest that one of the services' may take counts.
  const [boundary] = await ctx.sql<{ since: Date }[]>`
    SELECT least(statement_timestamp(), min(xact_start), CASE WHEN bool_or(backend_type IS NULL)
             THEN statement_timestamp() - make_interval(secs => ${LONGEST_ELSEWHERE_SEC}) END) AS since
      FROM pg_stat_activity WHERE datname = current_database()`;
  if (!boundary) throw new UnusableExport("could not determine the start of the export");
  const exportedAt = boundary.since.toISOString();
  const schema = expectedSchemaVersion().when;
  const read = (await ctx.sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (tx) => {
    const { revision } = await readInstanceRevision(tx);
    const [state] = await tx<
      { release: string | null; release_pinned: boolean; capacity: SetupContents["capacity"] }[]
    >`SELECT release, release_pinned, capacity FROM conditions.instance_state`;
    const installed = (await heldReleases(tx, ctx.secretsKey)).find(
      ({ digest }) => digest === state?.release,
    );
    if (state?.release_pinned && !installed) {
      throw new UnusableExport("the pinned release cannot be exported: repair or replace it first");
    }
    const sections = await readSections(tx, schema);
    const contents: SetupContents = {
      ...(installed
        ? {
            release: {
              digest: installed.digest,
              sequence: installed.sequence,
              ...installed.voucher,
              pinned: state?.release_pinned ?? false,
            },
          }
        : {}),
      capacity: state?.capacity ?? {},
      sections,
      references: await readReferences(tx, ctx.env),
    };
    return { revision, contents };
  })) as { revision: number; contents: SetupContents };
  const { revision, contents } = read;
  const file = await sealSetup(
    recoveryKey,
    { instance: ctx.instanceId, exportedAt, revision, schema },
    contents,
  );
  const digest = sha256(file);
  const counts = countsOf(contents);
  return { file, digest, exportedAt, revision, counts };
}

/** A receipt confirms the local copy. The operator still has to take it off the host. */
export async function saveSetup(
  ctx: InstanceContext,
  recoveryKey: SecretsKey,
  path: string,
  who: Actor,
) {
  const { file, ...receipt } = await exportSetup(ctx, recoveryKey);
  const { digest, exportedAt, revision, counts } = receipt;
  await fs.writeFile(path, file, { mode: 0o600, flag: "wx", flush: true });
  const dir = await fs.open(dirname(path), "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
  const copy = await openSetup(recoveryKey, await readPlainFile(path, MAX_FILE_BYTES));
  if (copy.digest !== digest || !readContents(copy.contents, copy.header.schema)) {
    throw new UnusableExport("the written setup failed verification: export again to a new path");
  }
  try {
    await recordDecision(ctx.sql, {
      ...who,
      action: "setup-export",
      baseRevision: revision,
      outcome: "committed",
      review: { digest, exportedAt },
      result: { bytes: file.length, counts },
    });
  } catch (cause) {
    throw new Error(
      `Setup file verified (${digest}), but its receipt is unconfirmed. Keep the file and check setup status.`,
      { cause },
    );
  }
  return { ...receipt, bytes: file.length, path };
}
