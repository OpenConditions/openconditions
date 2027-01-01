import { strictCredential } from "@openconditions/core/server";
import { tokenFromEnv } from "../api/bearer.js";
import type { MetricsListener } from "../metrics-server.js";

const PORT = "OPENCONDITIONS_ADMIN_PORT";
const HOST = "OPENCONDITIONS_ADMIN_HOST";
const TOKEN = "OPENCONDITIONS_ADMIN_TOKEN";

/** Every other secret a deployment gives this service: none of them administers it. */
const OTHER_SECRETS = [
  "OPENCONDITIONS_OPERATOR_TOKEN",
  "OPENCONDITIONS_METRICS_TOKEN",
  "OPENCONDITIONS_SECRETS_KEY",
  "OPENCONDITIONS_RECOVERY_KEY",
] as const;

/** Where the administration API listens, and the one token that opens it. */
export type AdminListener = Required<MetricsListener>;

/**
 * The administration API's own listener; undefined, and with it no such API at
 * all, while `OPENCONDITIONS_ADMIN_PORT` is unset or empty. It listens on
 * `OPENCONDITIONS_ADMIN_HOST`, the loopback address unless set, and always asks
 * for `OPENCONDITIONS_ADMIN_TOKEN`. Throws on anything but a port, on a port that
 * something else of this service has, so that no proxy in front of the
 * public API ever reaches it, and on a token that is already given out for something else.
 */
export function adminListenerFromEnv(
  taken: readonly (number | undefined)[],
  env: NodeJS.ProcessEnv = process.env,
): AdminListener | undefined {
  const raw = env[PORT]?.trim() ?? "";
  if (raw === "") return undefined;
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port > 65_535) {
    throw new Error(`${PORT}: "${raw}" is not a port (1 to 65535)`);
  }
  if (port !== 0 && taken.includes(port)) {
    throw new Error(`${PORT}: ${port} is taken by another listener of this service`);
  }
  const token = tokenFromEnv(env, TOKEN);
  if (token === undefined)
    throw new Error(`${PORT} needs ${TOKEN}: without it nobody may administer`);
  const shared = OTHER_SECRETS.find((name) => strictCredential(env, name) === token);
  if (shared !== undefined) {
    throw new Error(`${TOKEN} is the same as ${shared}: whoever holds that one could administer`);
  }
  return { host: env[HOST]?.trim() || "127.0.0.1", port, token };
}
