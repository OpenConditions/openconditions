import { BlockList, isIP, isIPv4, isIPv6, SocketAddress } from "node:net";

/** An address in its one spelling, a mapped IPv4 address as that; undefined for other text. */
function plainAddress(address: string): string | undefined {
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return undefined;
  return new SocketAddress({ address, family: "ipv6" }).address.replace(/^::ffff:(?=\d+\.)/, "");
}

/**
 * What a client is limited by: its IPv4 address, or the /64 network of its IPv6
 * address, since one host is usually handed all of that and would otherwise have
 * a new allowance at every address in it. Text that is no address is one client.
 */
export function clientAddressKey(address: string): string {
  const plain = plainAddress(address);
  if (plain === undefined) return "unknown";
  if (isIPv4(plain)) return plain;
  const [head = "", tail] = plain.split("::");
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const missing = tail === undefined ? 0 : 8 - groups(head).length - groups(tail).length;
  const all = [...groups(head), ...Array<string>(missing).fill("0"), ...groups(tail ?? "")];
  return `${all.slice(0, 4).join(":")}::/64`;
}

type Range = { start: number; end: number };

/**
 * BlockList also matches IPv4 against ::ffff:0:0/96. Covering all IPv6
 * therefore always covers all IPv4, and even a mix of the two families
 * can do it. Project each rule onto that /96 before checking for gaps.
 */
function ipv4Range(address: string, hostBits: number): Range | undefined {
  if (hostBits >= 32) {
    // A prefix this wide either contains the entire mapped block or misses it.
    const rule = new BlockList();
    rule.addSubnet(address, 128 - hostBits, "ipv6");
    return rule.check("0.0.0.0") ? { start: 0, end: 2 ** 32 } : undefined;
  }
  const ip = plainAddress(address);
  if (ip === undefined || !isIPv4(ip)) return undefined;
  const value = ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
  const size = 2 ** hostBits;
  const start = value - (value % size);
  return { start, end: start + size };
}

function coversEveryAddress(ranges: Range[]): boolean {
  let next = 0;
  for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
    if (start > next) return false;
    next = Math.max(next, end);
  }
  return next === 2 ** 32;
}

/**
 * Parses a comma-separated list of reverse proxies, each an address or subnet
 * (`10.0.0.2`, `172.18.0.0/16`, `fd00::/8`); undefined when none are named.
 * Any other entry throws an error naming `variable`. With `refuseEverything`
 * the whole list must leave some addresses untrusted in each family.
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
  const ranges: Range[] = [];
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
    if (options.refuseEverything) {
      if (bits === 0) throw new Error(`${variable}: entry #${index + 1} would trust every address`);
      const range = ipv4Range(address, max - (bits ?? max));
      if (range) ranges.push(range);
    }
    if (bits === undefined) list.addAddress(address, family);
    else list.addSubnet(address, bits, family);
  }
  if (coversEveryAddress(ranges)) {
    throw new Error(`${variable}: the combined ranges would trust every address`);
  }
  return list;
}

/** Whether `address` (an IPv4-mapped IPv6 address counting as its IPv4 address) is one of `proxies`. */
export function isTrustedProxy(proxies: BlockList, address: string | undefined): boolean {
  const plain = (address ?? "").replace(/^::ffff:(?=\d+\.)/i, "");
  if (plain === "" || isIP(plain) === 0) return false;
  return proxies.check(plain, isIPv4(plain) ? "ipv4" : "ipv6");
}
