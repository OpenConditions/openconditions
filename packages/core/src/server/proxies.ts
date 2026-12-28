import { BlockList, isIP, isIPv4 } from "node:net";

/**
 * Parses a comma-separated list of reverse proxies, each an address or subnet
 * (`10.0.0.2`, `172.18.0.0/16`, `fd00::/8`); undefined when none are named.
 * Any other entry throws an error naming `variable`. So does a zero prefix
 * with `refuseEverything`, since it would believe a header from any sender.
 */
export function parseProxyList(
  variable: string,
  raw: string | undefined,
  options: { refuseEverything?: boolean } = {},
): BlockList | undefined {
  const entries = (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0) return undefined;
  const list = new BlockList();
  for (const [index, entry] of entries.entries()) {
    const [address = "", prefix, extra] = entry.split("/");
    const family = isIP(address) === 4 ? "ipv4" : isIP(address) === 6 ? "ipv6" : undefined;
    const bits = prefix === undefined ? undefined : Number(prefix);
    const max = family === "ipv4" ? 32 : 128;
    if (
      family === undefined ||
      extra !== undefined ||
      (prefix !== undefined && !/^\d+$/.test(prefix)) ||
      (bits !== undefined && bits > max)
    ) {
      throw new Error(`${variable}: entry #${index + 1} is not an address or subnet`);
    }
    if (bits === 0 && options.refuseEverything) {
      throw new Error(`${variable}: entry #${index + 1} would trust every address`);
    }
    if (bits === undefined) list.addAddress(address, family);
    else list.addSubnet(address, bits, family);
  }
  return list;
}

/** Whether `address` (an IPv4-mapped IPv6 address counting as its IPv4 address) is one of `proxies`. */
export function isTrustedProxy(proxies: BlockList, address: string | undefined): boolean {
  const plain = (address ?? "").replace(/^::ffff:(?=\d+\.)/i, "");
  if (plain === "" || isIP(plain) === 0) return false;
  return proxies.check(plain, isIPv4(plain) ? "ipv4" : "ipv6");
}
