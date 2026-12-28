import proxyaddr from "@fastify/proxy-addr";
import { isTrustedProxy, parseProxyList } from "@openconditions/core/server";

const DEFAULT_TRUSTED_PROXY_RANGES = ["loopback", "linklocal", "uniquelocal"];

/**
 * Trust one reverse proxy only, and only when its peer address belongs to an
 * explicitly configured range. This keeps client-supplied X-Forwarded-For
 * entries beyond the OpenMapX proxy from influencing Fastify's `request.ip`.
 *
 * `chain` names the proxies in front of that one, and nothing else is ever
 * trusted beyond the first hop: neither `ranges` nor its private defaults,
 * which would let a client on a private network choose its own address.
 */
export function createTrustProxy(ranges: string | undefined, chain?: string) {
  const configuredRanges = (ranges ?? DEFAULT_TRUSTED_PROXY_RANGES.join(","))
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
