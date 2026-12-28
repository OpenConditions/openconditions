import type { BlockList } from "node:net";
import { parseProxyList } from "@openconditions/core/server";

export const TRUSTED_PROXIES_VARIABLE = "OPENCONDITIONS_CONTRIBUTIONS_TRUSTED_PROXIES";

/** How often an ignored `X-Forwarded-For` is reported at most. */
export const IGNORED_FORWARDED_WARNING_INTERVAL_MS = 10 * 60_000;

/**
 * The reverse proxies `X-Forwarded-For` is believed from; undefined when none
 * are named, so the client address is the connection's. A malformed list, or
 * one that covers every address, throws, so it stops the boot.
 */
export function resolveTrustedProxies(
  env: Record<string, string | undefined>,
): BlockList | undefined {
  return parseProxyList(TRUSTED_PROXIES_VARIABLE, env[TRUSTED_PROXIES_VARIABLE], {
    refuseEverything: true,
  });
}
