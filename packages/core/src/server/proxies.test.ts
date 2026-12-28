import { describe, expect, it } from "vitest";
import { isTrustedProxy, parseProxyList } from "./proxies.js";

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
