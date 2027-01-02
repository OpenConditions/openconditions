import { describe, expect, it } from "vitest";
import { literalSecrets } from "../credentials/literal.js";
import { loadCheckoutCatalog } from "../domains.js";

const feed = (main: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  operator: "own",
  product: "events",
  endpoints: { main: { url: "https://data.example.org/feed.xml", cadenceSec: 300, ...main } },
  ...more,
});

describe("a secret written out in a definition", () => {
  it.each([
    [{ url: "https://me:hunter22@data.example.org/x" }, "endpoints.main.url"],
    [{ url: "https://data.example.org/x?api_key=abc123&f=json" }, "endpoints.main.url"],
    [{ url: "https://data.example.org/x?authenticationkey=abc" }, "endpoints.main.url"],
    [{ url: "https://data.example.org/hook/aB3dE5fG7hJ9kL1mN3pQ5r/feed" }, "endpoints.main.url"],
    [{ urls: ["https://a.example/x", "https://a.example/x?token=t"] }, "endpoints.main.urls.1"],
    [{ headers: { "X-Api-Key": "abc123" } }, "endpoints.main.headers.X-Api-Key"],
    [{ headers: { Authorization: "Bearer abc" } }, "endpoints.main.headers.Authorization"],
    [{ headers: { Cookie: "session=1" } }, "endpoints.main.headers.Cookie"],
    [{ headers: { Referer: "https://me:hunter22@a.example/" } }, "endpoints.main.headers.Referer"],
    [{ method: "POST", body: '<LOGIN authenticationkey="abc123"/>' }, "endpoints.main.body"],
    [{ method: "POST", body: '{"clientSecret": "abc123"}' }, "endpoints.main.body"],
    [{ headers: { Accept: "-----BEGIN PRIVATE KEY-----\nAA" } }, "endpoints.main.headers.Accept"],
  ])("is found in %j", (main, path) => {
    expect(literalSecrets(feed(main))).toEqual([path]);
  });

  it("is found as the default of a credential", () => {
    const auth = { kind: "query-key", param: "k", credential: "region" };
    const credentials = {
      region: { title: "R", default: "abc" },
      api_token: { title: "T", default: "x" },
      area: { title: "A", default: "eu" },
    };
    expect(literalSecrets(feed({}, { auth, credentials }))).toEqual([
      "credentials.region.default",
      "credentials.api_token.default",
    ]);
  });

  it("is not what a definition fills in from a credential, or any other parameter", () => {
    for (const main of [
      // biome-ignore-start lint/suspicious/noTemplateCurlyInString: catalogue placeholders
      { headers: { Referer: "https://${user}:${password}@data.example.org/x" } },
      { url: "https://data.example.org/${subscription_id}?subscriptionID=${subscription_id}" },
      { headers: { "X-Api-Key": "${api_key}", Accept: "application/json" } },
      { body: '<LOGIN authenticationkey="${api_key}"/>' },
      // biome-ignore-end lint/suspicious/noTemplateCurlyInString: catalogue placeholders
      { url: "https://data.example.org/x?keyword=charging&sort=token_count&format=geojson" },
      { url: "https://data.example.org/4ca78c71-9e2e-4b4c-8f0e-2b7f3a8a7a55/file" },
      { body: '{"query": "select * from roads where key_figure > 1"}' },
    ]) {
      expect(literalSecrets(feed(main)), JSON.stringify(main)).toEqual([]);
    }
  });

  it("is in none of the definitions the project itself ships, public keys apart", () => {
    const catalog = loadCheckoutCatalog();
    const found = [...catalog.feeds, ...catalog.disabled].flatMap(({ id, endpoints }) =>
      literalSecrets({ endpoints }).map((path) => `${id} ${path}`),
    );
    expect(found).toEqual([]);
  });
});
