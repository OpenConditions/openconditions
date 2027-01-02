import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isGlobalAddress } from "../addresses.js";
import { assertPublicUrl, guardedFetch, type LookupFn, resolvePublicIps } from "../egress.js";
import { impersonatingFetch } from "../impersonate.js";

/** Addresses of something other than one public host, by what they are. */
const REFUSED: Record<string, string[]> = {
  "this network": ["0.0.0.0", "0.1.2.3"],
  "private IPv4": ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1"],
  "shared address space": ["100.64.0.1", "100.127.255.255"],
  "loopback IPv4": ["127.0.0.1", "127.255.255.254"],
  "link-local and metadata": ["169.254.0.1", "169.254.169.254"],
  "a cloud's own host": ["168.63.129.16"],
  "protocol assignments": ["192.0.0.1", "192.0.0.192"],
  documentation: ["192.0.2.1", "198.51.100.1", "203.0.113.1", "2001:db8::1", "3fff::1"],
  "former relays": ["192.88.99.1"],
  benchmarking: ["198.18.0.1", "198.19.255.255", "2001:2::1"],
  "multicast, reserved, broadcast": ["224.0.0.1", "239.1.1.1", "240.0.0.1", "255.255.255.255"],
  "unspecified and loopback IPv6": ["::", "::1", "0:0:0:0:0:0:0:1"],
  "IPv4-compatible": ["::127.0.0.1", "::7f00:1", "::8.8.8.8"],
  "IPv4-mapped": [
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::FFFF:10.0.0.1",
    "0:0:0:0:0:ffff:a9fe:a9fe",
  ],
  "IPv4-translated": ["::ffff:0:127.0.0.1", "::ffff:0:808:808"],
  NAT64: ["64:ff9b::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a00:1", "64:ff9b:1::808:808"],
  "6to4": ["2002:7f00:1::", "2002:a9fe:a9fe::1", "2002:c0a8:101::1"],
  Teredo: ["2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2"],
  "overlay ids": ["2001:10::1", "2001:20::1"],
  "unique local": ["fc00::1", "fd00:ec2::254", "fd12:3456:789a::1"],
  "link-local IPv6": ["fe80::1", "fea0::1", "febf::1"],
  "site-local": ["fec0::1", "feff::1"],
  "multicast IPv6": ["ff02::1", "ff0e::1"],
  discarded: ["100::1"],
  "segment routing": ["5f00::1"],
  "never given out": ["4000::1", "8000::1", "1::1"],
};

const ALLOWED = [
  "1.1.1.1",
  "9.255.255.255",
  "11.0.0.0",
  "93.184.216.34",
  "100.63.255.255",
  "100.128.0.0",
  "126.255.255.255",
  "128.0.0.0",
  "168.63.129.17",
  "172.15.255.255",
  "172.32.0.0",
  "192.0.1.1",
  "198.17.255.255",
  "198.20.0.0",
  "223.255.255.255",
  "2606:2800:220:1:248:1893:25c8:1946",
  "2a00:1450:4001:81b::200e",
  "2001:4860:4860::8888",
  "::ffff:93.184.216.34",
  "64:ff9b::5db8:d822",
  "2002:5db8:d822::1",
];

const refused = Object.entries(REFUSED).flatMap(([what, all]) =>
  all.map((address) => [address, what] as const),
);
const urlOf = (address: string) => `https://${address.includes(":") ? `[${address}]` : address}/`;
const answers =
  (...addresses: string[]): LookupFn =>
  async () =>
    addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

describe("the addresses a request may go to", () => {
  it.each(refused)("refuses %s (%s), however it is given", async (address) => {
    expect(isGlobalAddress(address)).toBe(false);
    expect(() => assertPublicUrl(urlOf(address))).toThrow(/internal\/private/);
    await expect(resolvePublicIps("feed.test", answers(address))).rejects.toThrow(/private IP/);
    // One address among public ones is enough: the socket may pick it.
    await expect(resolvePublicIps("feed.test", answers("1.1.1.1", address))).rejects.toThrow(
      /private IP/,
    );
  });

  it.each(ALLOWED)("allows %s", async (address) => {
    expect(isGlobalAddress(address)).toBe(true);
    expect(() => assertPublicUrl(urlOf(address))).not.toThrow();
    await expect(resolvePublicIps("feed.test", answers(address))).resolves.toHaveLength(1);
  });

  it.each([
    "http://2130706433/", // decimal
    "http://0x7f000001/", // hexadecimal
    "http://017700000001/", // octal
    "http://0177.0.0.1/",
    "http://0x7f.0.0.0x1/",
    "http://127.1/",
    "http://127.0.0.1./", // trailing dot
    "http://0xa9fea9fe/",
    "http://169.254.43518/",
    "http://%31%32%37.0.0.1/", // percent encoded
    "http://①②⑦.0.0.1/", // other digits
    "http://127。0。0。1/", // other dots
    "http://user@127.0.0.1/",
    "http://[::ffff:127.0.0.1]/",
    "http://[0:0:0:0:0:FFFF:7F00:0001]/",
    "http://[::ffff:0x7f.1]/",
    "http://[fe80::1%25eth0]/", // zone
    "http://[2606:4700::1%25eth0]/",
    "http://localhost/",
    "http://LOCALHOST./",
    "http://ingest.localhost/",
    "http://ingest.localhost./",
  ])("refuses %s", (url) => {
    expect(() => assertPublicUrl(url)).toThrow();
  });

  it.each(["fe80::1%en0", "2606:4700::1%en0", "127.0.0.1.", "0177.0.0.1", "1.1.1", "", "feed"])(
    "takes the answer %s for no public address",
    async (address) => {
      expect(isGlobalAddress(address)).toBe(false);
      await expect(resolvePublicIps("feed.test", answers(address))).rejects.toThrow(/private IP/);
    },
  );
});

describe("redirects", () => {
  let server: Server;
  let port = 0;
  let reached = 0;
  beforeAll(async () => {
    server = createServer((_req, res) => {
      reached += 1;
      res.end("internal");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  const options = { maxBytes: 1_000, timeoutMs: 2_000, maxRedirects: 3 };
  const redirecting = (location: string) =>
    (async () => new Response(null, { status: 302, headers: { location } })) as typeof fetch;

  it.each(["127.0.0.1", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "2130706433", "localhost"])(
    "never follows one to %s",
    async (host) => {
      const start = redirecting(`http://${host}:${port}/`);
      await expect(guardedFetch(start, options)("http://93.184.216.34/")).rejects.toThrow(
        /internal\/private/,
      );
      const client = { fetch: redirecting(`https://${host}:${port}/`) as never };
      await expect(
        guardedFetch(
          undefined,
          options,
          { client: impersonatingFetch(client) },
          answers("93.184.216.34"),
        )("https://feed.test/"),
      ).rejects.toThrow(/internal\/private/);
      // The guard's own sockets are refused the same way.
      await expect(guardedFetch(undefined, options)(`http://${host}:${port}/`)).rejects.toThrow(
        /internal\/private/,
      );
      expect(reached).toBe(0);
    },
  );

  it("takes no publisher to a private host the operator allows for its own requests", async () => {
    const allowing = { ...options, allowedHosts: new Set(["overpass"]) };
    const lookup: LookupFn = async (name) =>
      name === "overpass"
        ? [{ address: "172.18.0.13", family: 4 }]
        : [{ address: "93.184.216.34", family: 4 }];
    const seen: string[] = [];
    const base = (async (input: string) => {
      seen.push(input);
      return input.endsWith("/start")
        ? new Response(null, { status: 302, headers: { location: "http://overpass/api" } })
        : new Response("osm");
    }) as unknown as typeof fetch;
    const request = guardedFetch(base, allowing, {}, lookup);
    await expect(request("http://feed.test/start")).rejects.toThrow(/private/);
    expect(seen).toEqual(["http://feed.test/start"]);
    // From that host itself it may.
    expect(await (await request("http://overpass/start")).text()).toBe("osm");
  });
});
