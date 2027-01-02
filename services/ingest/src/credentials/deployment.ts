import { type CredentialEnv, readCredential } from "@openconditions/core/server";
import {
  type CatalogFeed,
  type CredentialValues,
  feedCredentialNames,
  managedInterpreters,
} from "@openconditions/ingest-framework";
import { SECRET_VARIABLES, SETTING_VARIABLES } from "./provisioned.js";

/**
 * What the deployment itself provisions: secrets and settings in its
 * environment, or in the files that names. Which variable holds which credential is
 * fixed in the image. A release, or a feed defined here, that declares
 * any other credential finds no variable for it, whatever it calls it.
 */

/** What the deployment holds of one account. */
export interface DeploymentSet {
  /** By field. */
  values: Readonly<Record<string, string>>;
  /** What is set and yields no value, each in words; such a set serves nothing. */
  problems: readonly string[];
}

/** One variable, or the file its `_FILE` form names: a value, nothing, or what is wrong with it. */
function read(env: CredentialEnv, variable: string): { value?: string; problem?: string } {
  if (env[variable]?.trim() && env[`${variable}_FILE`]?.trim()) {
    return { problem: `${variable} and ${variable}_FILE are both set: set one` };
  }
  const found = readCredential(env, variable);
  // Said without the path: what a feed lacks is told to whoever reads its status.
  if ("failure" in found) {
    return { problem: `${variable}_FILE names a file that is empty or cannot be read` };
  }
  return "value" in found ? { value: found.value } : {};
}

/** Everything the deployment provisions for an account, whichever feed asks. */
export function deploymentSet(env: CredentialEnv, account: string): DeploymentSet {
  const values: Record<string, string> = {};
  const problems: string[] = [];
  for (const [name, variable] of Object.entries(SECRET_VARIABLES)) {
    if (!name.startsWith(`${account}.`)) continue;
    const { value, problem } = read(env, variable);
    if (value !== undefined) values[name.slice(account.length + 1)] = value;
    if (problem !== undefined) problems.push(problem);
  }
  return { values, problems };
}

/** The variable a deployment may set for a credential; undefined where the image knows none. */
export const variableOf = (name: string): string | undefined => SECRET_VARIABLES[name];

/** An explicit deployment setting. Invalid input must not select a different OAuth client. */
export function configuredSetting(
  env: CredentialEnv,
  name: string,
): { value?: string; problem?: string } {
  const variable = SETTING_VARIABLES[name];
  return variable === undefined ? {} : read(env, variable);
}

/** An instance setting (a base URL, no secret): what the deployment sets, else its declared default. */
export function deploymentSetting(
  env: CredentialEnv,
  name: string,
  fallback?: string,
): string | undefined {
  if (name === "overpass.urls") {
    const grant = managedInterpreters(env);
    if (grant !== undefined) return grant.join(",") || "http://127.0.0.1:1";
  }
  return configuredSetting(env, name).value ?? fallback;
}

/**
 * What the environment alone holds for a feed of this checkout's catalogue: for
 * a developer's or a qualification command, which has no instance to ask.
 */
export function deploymentValues(env: CredentialEnv, feed: CatalogFeed): CredentialValues {
  const names = feedCredentialNames(feed);
  const secrets = [...new Set(names.map(({ account }) => account))].flatMap((account) => {
    const { values, problems } = deploymentSet(env, account);
    if (problems.length > 0) throw new Error(problems.join("; "));
    return Object.entries(values).map(([field, value]) => [`${account}.${field}`, value]);
  });
  const settings = names.flatMap(({ name, setting }) => {
    const value = setting ? deploymentSetting(env, name) : undefined;
    return value === undefined ? [] : [[name, value]];
  });
  return Object.fromEntries([...secrets, ...settings]);
}
