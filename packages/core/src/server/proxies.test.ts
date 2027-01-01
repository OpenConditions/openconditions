import { describe, expect, it } from "vitest";
import { clientAddressKey, isTrustedProxy, parseProxyList } from "./proxies.js";

describe("clientAddressKey", () => {
  it.each([
    ["192.0.2.7", "192.0.2.7"],
    ["::ffff:192.0.2.7", "192.0.2.7"],
    ["::ffff:c000:207", "192.0.2.7"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001:DB8:0:0:ffff::9", "2001:db8:0:0::/64"],
    ["2001:db8:0:1::1", "2001:db8:0:1::/64"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["::1", "0:0:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["192.0.2.7:50000", "unknown"],
    ["unknown", "unknown"],
    ["", "unknown"],
  ])("counts %s as %s", (address, key) => {
    expect(clientAddressKey(address)).toBe(key);
  });
});

describe("parseProxyList", () => {
  it("names no proxy when the setting is missing or holds no entry", () => {
    expect(parseProxyList("PROXIES", undefined)).toBeUndefined();
    expect(parseProxyList("PROXIES", " , ")).toBeUndefined();
  });

  it.each(["1", "true", "*", "loopback", "uniquelocal", "proxy.example.org", "10.0.0.0/33"])(
    "rejects %s, naming the setting and the entry",
    (entry) => {
      expect(() => parseProxyList("PROXIES", `192.0.2.1, ${entry}`)).toThrow(
        "PROXIES: entry #2 is not an address or subnet",
      );
    },
  );

  it.each(["0.0.0.0/0", "::/0"])("rejects %s only when asked to refuse everything", (entry) => {
    expect(parseProxyList("PROXIES", entry)).toBeDefined();
    expect(() => parseProxyList("PROXIES", entry, { refuseEverything: true })).toThrow(
      "PROXIES: entry #1 would trust every address",
    );
  });

  it.each([
    "0.0.0.0/1,128.0.0.0/1",
    "192.0.2.1/2,0.0.0.0/1,128.0.0.0/2,10.0.0.0/8",
    "::/1,8000::/1",
    "8000::/1,4000::/2,2001:db8::/2",
    "::ffff:0:0/96",
    "::fffe:0:0/95",
    "0.0.0.0/1,::ffff:128.0.0.0/97",
  ])("rejects universal coverage by %s only for the new settings", (raw) => {
    expect(parseProxyList("PROXIES", raw)).toBeDefined();
    expect(() => parseProxyList("PROXIES", raw, { refuseEverything: true })).toThrow(
      /PROXIES: .*trust every address/,
    );
  });

  it("counts overlaps once and lets a single address fill the last gap", () => {
    const exceptZero = Array.from({ length: 32 }, (_, i) => {
      const octets = [0, 0, 0, 0];
      octets[Math.floor(i / 8)] = 128 >> (i % 8);
      return `${octets.join(".")}/${i + 1}`;
    }).join(",");
    const raw = `128.0.0.0/1,${exceptZero},::ffff:0.0.0.1,2001:db8::/32`;
    const options = { refuseEverything: true };
    const proxies = parseProxyList("PROXIES", raw, options)!;
    expect(isTrustedProxy(proxies, "0.0.0.0")).toBe(false);
    expect(isTrustedProxy(proxies, "0.0.0.1")).toBe(true);
    expect(() => parseProxyList("PROXIES", `${raw},0.0.0.0`, options)).toThrow(
      /trust every address/,
    );
  });

  it("allows all of IPv6 except a single mapped address", () => {
    // At each bit of ::ffff:0:0, cover the sibling prefix instead.
    const raw = Array.from({ length: 128 }, (_, i) => {
      const groups = [0, 0, 0, 0, 0, 0xffff, 0, 0];
      const index = Math.floor(i / 16);
      groups[index] = groups[index]! ^ (0x8000 >> (i % 16));
      return `${groups.map((n) => n.toString(16)).join(":")}/${i + 1}`;
    }).join(",");
    const options = { refuseEverything: true };
    const proxies = parseProxyList("PROXIES", raw, options)!;
    expect(isTrustedProxy(proxies, "ffff::1")).toBe(true);
    expect(isTrustedProxy(proxies, "0.0.0.0")).toBe(false);
    expect(isTrustedProxy(proxies, "0.0.0.1")).toBe(true);
    expect(() => parseProxyList("PROXIES", `${raw},::ffff:0:0`, options)).toThrow(
      /trust every address/,
    );
  });
});

describe("isTrustedProxy", () => {
  const proxies = parseProxyList("PROXIES", "192.0.2.0/24, 2001:db8::/32")!;

  it("matches the named addresses, an IPv4-mapped one included", () => {
    expect(isTrustedProxy(proxies, "192.0.2.7")).toBe(true);
    expect(isTrustedProxy(proxies, "::ffff:192.0.2.7")).toBe(true);
    expect(isTrustedProxy(proxies, "2001:db8::7")).toBe(true);
  });

  it.each([
    undefined,
    "",
    "unknown",
    "192.0.2.7:443",
    "[2001:db8::7]",
    "198.51.100.1",
    "2001:db9::1",
  ])("does not trust %s", (address) => {
    expect(isTrustedProxy(proxies, address)).toBe(false);
  });
});
