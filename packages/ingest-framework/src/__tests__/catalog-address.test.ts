import { describe, expect, it } from "vitest";
import { z } from "zod";
import { addressIssue } from "../catalog/address.js";
import { endpointSchema, feedAuthSchema, feedBaseShape } from "../catalog/schema.js";
import { endpointAddresses, resolveEndpointUrls } from "../catalog/templates.js";
import { assertPublicUrl } from "../egress.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

// biome-ignore-start lint/suspicious/noTemplateCurlyInString: catalogue placeholders
const REFUSED: [string, RegExp][] = [
  ["https://attacker.example\\${x}@api.example/feed", /backslash/],
  ["https://attacker.example\\@api.example/feed", /backslash/],
  ["https:\\\\attacker.example/feed", /backslash/],
  ["https://api.example/a\\b", /backslash/],
  [" https://api.example/feed", /whitespace/],
  ["https://attacker.example/\t@api.example/feed", /whitespace/],
  ["https://api.\nexample/feed", /whitespace/],
  ["https://api.example/\u0000", /control/],
  ["https://api.\u200bexample/feed", /control/],
  ["https://api.example@attacker.example/feed", /login/],
  ["https://${user}:${password}@api.example/feed", /login/],
  ["https://@api.example/feed", /login/],
  ["https://${x}.example/feed", /written out/],
  ["https://api.example${x}/feed", /written out/],
  ["https://api.example{item}/feed", /written out/],
  ["https://{west}/feed", /written out/],
  ["https:attacker.example/feed", /begins with/],
  ["https:///attacker.example/feed", /begins with/],
  ["//attacker.example/feed", /begins with/],
  ["ftp://api.example/feed", /begins with/],
  ["${x}/feed", /begins with/],
  ["{item}", /begins with/],
  ["https://api.example:port/feed", /no address/],
];
const ACCEPTED = [
  "https://api.example/feed",
  "http://api.example:8080/${x}/feed?a=${x}&b={west}#top",
  "https://api.example/{item}",
  "https://api.example/it@home/Straße",
  "https://[2001:db8::1]/feed",
];

describe("an address of a definition", () => {
  const field = (schema: z.ZodType, value: unknown) =>
    (schema.safeParse(value).error?.issues ?? []).map(({ message }) => message).join("; ");
  const endpoint = { cadenceSec: 60 };
  const login = {
    kind: "oauth2-authorization-code",
    authorizeUrl: "https://a.example",
    tokenUrl: "https://a.example",
    redirectUri: "https://a.example",
    clientId: "id",
  };

  it.each(REFUSED)("is not %j", (address, why) => {
    expect(addressIssue(address)).toMatch(why);
    expect(addressIssue(address)).not.toContain("attacker");
    expect(field(endpointSchema, { ...endpoint, url: address })).toMatch(why);
    expect(field(endpointSchema, { ...endpoint, urls: ["https://a", address] })).toMatch(why);
    for (const at of ["authorizeUrl", "tokenUrl", "redirectUri"]) {
      expect(field(feedAuthSchema, { ...login, [at]: address }), at).toMatch(why);
    }
    const client = { kind: "oauth2-client-credentials", clientId: "id", clientSecret: "secret" };
    expect(field(feedAuthSchema, { ...client, tokenUrl: address })).toMatch(why);
    for (const link of ["homepage", "licenseUrl", "privacyUrl"] as const) {
      expect(field(z.object(feedBaseShape).shape[link], address), link).toMatch(why);
    }
    expect(field(feedBaseShape.terms, { url: address })).toMatch(why);
  });

  it.each(ACCEPTED)("is %j", (address) => {
    expect(addressIssue(address)).toBeUndefined();
    expect(field(endpointSchema, { ...endpoint, url: address })).toBe("");
  });

  it("may begin with a shared setting, which nothing but its path follows", () => {
    for (const rest of ["", "/api/interpreter", "?q=1"]) {
      expect(field(endpointSchema, { ...endpoint, url: `\${@overpass.urls}${rest}` })).toBe("");
    }
    for (const rest of [".attacker.example/", "@attacker.example/", ":80/", "x"]) {
      expect(field(endpointSchema, { ...endpoint, url: `\${@overpass.urls}${rest}` })).not.toBe("");
    }
    expect(field(feedAuthSchema, { ...login, tokenUrl: "${@overpass.urls}/token" })).not.toBe("");
  });

  it("is the item alone only where the links of a listing are walked", () => {
    const walk = { ...endpoint, url: "{item}", each: { role: "index", links: ["(a)"] } };
    expect(field(endpointSchema, walk)).toBe("");
    const listed = { role: "index", records: "r", field: "url" };
    expect(field(endpointSchema, { ...walk, each: listed })).toMatch(/begins with/);
  });
});

describe("the addresses an endpoint asks", () => {
  const shared = {
    overpass: { urls: { title: "Overpass", default: "https://a.test/,https://b.test" } },
  };
  const of = (main: object, more: object = {}) =>
    endpointAddresses(
      catalogFeed(
        { homepage: "https://c.test", endpoints: { main: { cadenceSec: 60, ...main } }, ...more },
        shared,
      ),
      "main",
    );

  it("keep the host of a setting, whatever path the template repeats of it", () => {
    const settings = { home: { url: { title: "URL", default: "https://a.test" } } };
    const credentials = { tag: { title: "Tag", default: ".elsewhere.test/?" } };
    for (const again of ["//a.test", "/a.test", "//a.test/"]) {
      const feed = catalogFeed(
        {
          homepage: "https://c.test",
          endpoints: { main: { cadenceSec: 60, url: `\${@home.url}${again}\${tag}@c.test/feed` } },
          credentials,
        },
        settings,
      );
      const asked = [
        ...endpointAddresses(feed, "main"),
        ...resolveEndpointUrls(feed, "main", { "xx-test-events.tag": ".elsewhere.test/?" }),
      ];
      expect(asked.map((url) => new URL(url).hostname)).toEqual(["a.test", "a.test"]);
    }
  });

  it("are those of its requests, each setting filled in and no credential", () => {
    expect(of({ url: "${@overpass.urls}/api", expand: "@overpass.urls" })).toEqual([
      "https://a.test/api",
      "https://b.test/api",
    ]);
    const credentials = { key: { title: "Key", default: "public" } };
    expect(of({ url: "https://c.test/${key}?k=${key}" }, { credentials })).toEqual([
      "https://c.test/***?k=***",
    ]);
    // A list nobody entered yet asks nothing, and is still reviewed for where it will go.
    expect(of({ url: "https://c.test/${key}", expand: "key" }, { credentials })).toEqual([
      "https://c.test/***",
    ]);
  });

  it("are its own, whatever list it is asked once for each of", () => {
    expect(of({ url: "https://c.test/x", expand: "@overpass.urls" })).toContain("https://c.test/x");
  });
});
// biome-ignore-end lint/suspicious/noTemplateCurlyInString: catalogue placeholders

it("is asked by no login, wherever an address comes from", () => {
  for (const url of ["https://me:hunter22@example.com/x", "https://me@example.com/"]) {
    expect(() => assertPublicUrl(url)).toThrow(/login/);
    expect(() => assertPublicUrl(url)).not.toThrow(/hunter22/);
  }
});
