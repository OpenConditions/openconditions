/**
 * Which network addresses this software may send a request to. Every address,
 * from wherever it comes (a URL, a DNS answer, a redirect), is judged here and
 * by its bytes: one address has many spellings.
 */

import { isIPv4, isIPv6 } from "node:net";

/** An IPv4 network: its first address and the length of its prefix. */
type Network = readonly [first: number, bits: number];

const ipv4 = (a: number, b: number, c = 0, d = 0): number =>
  ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;

/** The IPv4 space that is no global unicast, after IANA's special-purpose registry. */
const IPV4_REFUSED: readonly Network[] = [
  [ipv4(0, 0), 8], // this network
  [ipv4(10, 0), 8], // private
  [ipv4(100, 64), 10], // shared by a provider's customers
  [ipv4(127, 0), 8], // loopback
  [ipv4(168, 63, 129, 16), 32], // a virtual machine's own host at Azure, though the address is public
  [ipv4(169, 254), 16], // link-local, metadata services included
  [ipv4(172, 16), 12], // private
  [ipv4(192, 0, 0), 24], // protocol assignments, metadata services included
  [ipv4(192, 0, 2), 24], // documentation
  [ipv4(192, 88, 99), 24], // former 6to4 relays
  [ipv4(192, 168), 16], // private
  [ipv4(198, 18), 15], // benchmarking
  [ipv4(198, 51, 100), 24], // documentation
  [ipv4(203, 0, 113), 24], // documentation
  [ipv4(224, 0), 3], // multicast, reserved and broadcast
];

const globalIpv4 = (address: number): boolean =>
  !IPV4_REFUSED.some(([first, bits]) => address >>> (32 - bits) === first >>> (32 - bits));

/** The eight groups of an IPv6 address, or undefined for one bound to a zone. */
function ipv6Groups(address: string): number[] | undefined {
  if (!isIPv6(address) || address.includes("%")) return undefined;
  const groups = (part: string): number[] =>
    part === ""
      ? []
      : part.split(":").flatMap((group) => {
          if (!group.includes(".")) return [Number.parseInt(group, 16)];
          const value = ipv4Value(group);
          return [value >>> 16, value & 0xffff];
        });
  const [head = "", tail] = address.split("::");
  const before = groups(head);
  const after = groups(tail ?? "");
  return [...before, ...Array<number>(8 - before.length - after.length).fill(0), ...after];
}

const ipv4Value = (address: string): number => {
  const [a = 0, b = 0, c = 0, d = 0] = address.split(".").map(Number);
  return ipv4(a, b, c, d);
};

/**
 * Whether `address` is one of a single host on the public Internet. An IPv6
 * address that stands for an IPv4 one (mapped, NAT64, 6to4) is judged as that;
 * of the others only the space given out to networks counts. Text that is no
 * address, or one bound to a zone, never is.
 */
export function isGlobalAddress(address: string): boolean {
  if (isIPv4(address)) return globalIpv4(ipv4Value(address));
  const groups = ipv6Groups(address);
  if (groups === undefined) return false;
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = groups;
  const embedded = (high: number, low: number) => globalIpv4(((high << 16) | low) >>> 0);
  const zeros = (...parts: number[]) => parts.every((part) => part === 0);
  if (zeros(a, b, c, d, e) && f === 0xffff) return embedded(g, h);
  if (a === 0x64 && b === 0xff9b && zeros(c, d, e, f)) return embedded(g, h);
  if (a === 0x2002) return embedded(b, c);
  if (a >>> 13 !== 0b001) return false; // outside 2000::/3
  if (a === 0x2001 && b < 0x200) return false; // protocol assignments, Teredo included
  if (a === 0x2001 && b === 0xdb8) return false; // documentation
  if (a === 0x3fff && b < 0x1000) return false; // documentation
  return true;
}

/** A URL's host as it is compared: lower case, an IPv6 address without its brackets. */
export const hostOfUrl = (url: URL): string =>
  url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();

/** Whether a URL's host is an address rather than a name. `URL` has already undone every other notation of one. */
export const isAddress = (host: string): boolean => isIPv4(host) || isIPv6(host);
