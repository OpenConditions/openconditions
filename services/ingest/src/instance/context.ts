import { join } from "node:path";
import { resolveInstanceId, type SecretsKey, secretsKeyFromEnv } from "@openconditions/core/server";
import type { Catalog } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { releaseArtifacts } from "../importers/artifacts.js";
import { imageRelease, importers, useArtifacts } from "../importers/installed.js";
import { ExecutionCache } from "../releases/store.js";
import { type InstanceContext, readBasis, viewOf } from "./basis.js";

/** What the instance's operations work with in this process, by its deployment's settings. */
export async function openInstance(
  sql: postgres.Sql,
  instanceId: string,
  secretsKey: SecretsKey,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InstanceContext> {
  return {
    sql,
    instanceId,
    secretsKey,
    image: await imageRelease(),
    cache: new ExecutionCache(join(env["OPENCONDITIONS_STATE_DIR"] || "/data", "importers")),
    importers: importers(),
    env,
  };
}

/**
 * The catalogue an operator's command works by, and from then on the readers its
 * process decodes with: the installed release's, and before one is installed the
 * image's. Throws where the installed one cannot be read by this version.
 */
export async function useInstalledRelease(
  sql: postgres.Sql,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Catalog> {
  const ctx = await openInstance(sql, resolveInstanceId(env), secretsKeyFromEnv(env), env);
  const { installed, unreadable, configuration } = await readBasis(ctx);
  if (unreadable !== undefined) throw new Error(unreadable);
  const image = { ...ctx.image, voucher: { origin: "image" as const } };
  const { release, catalog } = installed ?? (await viewOf(image, configuration));
  useArtifacts(releaseArtifacts(release));
  return catalog;
}
