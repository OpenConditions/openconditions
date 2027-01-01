import {
  type SecretsKey,
  verifyInstanceId,
  verifySecretsKeyCheck,
} from "@openconditions/core/server";
import { readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { SECRET_VARIABLES } from "../credentials/provisioned.js";
import type { InstanceContext } from "../instance/basis.js";
import { type Actor, recordDecision } from "../instance/decisions.js";
import { sha256 } from "../releases/release.js";
import { heldReleases } from "../releases/store.js";
import { readSection, SECTION_NAMES, type SectionName, type SetupContents } from "./contents.js";
import { sameKey, sealSetup, UnusableExport } from "./file.js";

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
  const provisioned = Object.entries(SECRET_VARIABLES).filter(
    ([, variable]) => env[variable]?.trim() || env[`${variable}_FILE`]?.trim(),
  );
  return {
    logins: logins.map(({ name }) => name),
    deployment: provisioned.map(([name]) => name),
    issuerKeys: issuers.map(({ name }) => name),
    settings: rememberedSettings(env),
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
  who: Actor,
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
    const sections = {} as SetupContents["sections"];
    for (const name of SECTION_NAMES) sections[name] = await readSection(tx, name);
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
  const exportedAt = new Date().toISOString();
  const file = await sealSetup(
    recoveryKey,
    { instance: ctx.instanceId, exportedAt, revision },
    contents,
  );
  const digest = sha256(file);
  const counts = countsOf(contents);
  await recordDecision(ctx.sql, {
    ...who,
    action: "setup-export",
    baseRevision: revision,
    outcome: "committed",
    review: { digest, exportedAt },
    result: { bytes: file.length, counts },
  });
  return { file, digest, exportedAt, revision, counts };
}
