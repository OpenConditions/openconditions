import proxyaddr from "@fastify/proxy-addr";
import { isTrustedProxy, parseProxyList } from "@openconditions/core/server";

/**
 * Whose `X-Forwarded-For` Fastify takes for `request.ip`: nobody's unless
 * `ranges` names the reverse proxy that connects, since any client can send the
 * header and would choose the address it is limited by.
 *
 * `chain` names the proxies in front of that one, and nothing else is ever
 * trusted beyond the first hop, `ranges` included.
 */
export function createTrustProxy(ranges: string | undefined, chain?: string) {
  const configuredRanges = (ranges ?? "")
    .split(",")
    .map((range) => range.trim())
    .filter(Boolean);
  const isTrustedAddress = proxyaddr.compile(configuredRanges);

  const chainProxies = parseProxyList("TRUST_PROXY_CHAIN_CIDRS", chain, { refuseEverything: true });

  return (address: string, hop: number): boolean =>
    hop === 0
      ? isTrustedAddress(address, hop)
      : chainProxies !== undefined && isTrustedProxy(chainProxies, address);
}
