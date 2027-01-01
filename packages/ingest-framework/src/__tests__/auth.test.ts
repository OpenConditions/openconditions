import { describe, expect, it, vi } from "vitest";
import { makeAuthorizedFetch, missingCredentials, normalizePem } from "../auth.js";
import type { CatalogFeed } from "../catalog/types.js";
import { createFetchState, fetchEndpoint } from "../fetch.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

// mTLS must route through undici's OWN fetch (version-matched to its Agent), not
// the injected base fetch. Mock undici.fetch (keeping the real Agent) so the test
// can assert the dispatcher is passed without opening a real TLS connection.
const { undiciFetchMock } = vi.hoisted(() => ({ undiciFetchMock: vi.fn() }));
vi.mock("undici", async (orig) => {
  const actual = await orig<typeof import("undici")>();
  return { ...actual, fetch: undiciFetchMock };
});

/** A fake fetch that records the (url, init) it was called with and returns 200. */
function recorder(body = "{}") {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push({ url: typeof input === "string" ? input : input.toString(), init });
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

function header(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

/** A feed `xx-test-events` with the given auth; its credentials are `xx-test-events.<field>`. */
function authFeed(
  auth?: CatalogFeed["auth"],
  credentials: CatalogFeed["credentials"] = {},
  extra: Partial<CatalogFeed> = {},
): CatalogFeed {
  return catalogFeed({ ...(auth ? { auth } : {}), credentials, ...extra });
}

const field = (title: string, more: { optional?: boolean; default?: string } = {}) => ({
  title,
  ...more,
});

const ohgoFlowFeed = catalogFeed({
  region: "us",
  subdivision: "oh",
  operator: "ohgo",
  product: "flow",
  auth: { kind: "query-key", param: "api-key", credential: "@us-oh-ohgo.api_key" },
});

describe("normalizePem", () => {
  // 130 base64 chars → must re-wrap onto 3 lines (64+64+2).
  const b64 = "A".repeat(64) + "B".repeat(64) + "C".repeat(2);

  it("reconstructs canonical PEM from a single-line value with a Bag Attributes preamble", () => {
    const mangled = `Bag Attributes friendlyName: x localKeyID: 01 02 -----BEGIN CERTIFICATE----- ${b64} -----END CERTIFICATE-----`;
    const out = normalizePem(mangled);
    const lines = out.trimEnd().split("\n");
    expect(lines[0]).toBe("-----BEGIN CERTIFICATE-----");
    expect(lines.at(-1)).toBe("-----END CERTIFICATE-----");
    expect(out).not.toContain("Bag Attributes");
    // body re-wrapped at <=64 cols and byte-identical to the source base64
    const body = lines.slice(1, -1);
    expect(body.every((l) => l.length <= 64)).toBe(true);
    expect(body.join("")).toBe(b64);
  });

  it("normalizes a key whose newlines were collapsed to spaces", () => {
    const out = normalizePem(`-----BEGIN PRIVATE KEY----- ${b64} -----END PRIVATE KEY-----`);
    expect(out.startsWith("-----BEGIN PRIVATE KEY-----\n")).toBe(true);
    expect(out.trimEnd().endsWith("\n-----END PRIVATE KEY-----")).toBe(true);
  });

  it("preserves the order and labels of adjacent complete blocks", () => {
    const chain =
      "-----BEGIN CERTIFICATE----- AAAA -----END CERTIFICATE-----" +
      "-----BEGIN CERTIFICATE----- BBBB -----END CERTIFICATE-----" +
      "-----BEGIN RSA PRIVATE KEY----- CCCC -----END RSA PRIVATE KEY-----";
    expect(normalizePem(chain)).toBe(
      "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n" +
        "-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----\n" +
        "-----BEGIN RSA PRIVATE KEY-----\nCCCC\n-----END RSA PRIVATE KEY-----\n",
    );
  });

  it("never joins mismatched boundaries or includes an unfinished block in a later one", () => {
    const mismatch = "-----BEGIN CERTIFICATE----- AAAA -----END PRIVATE KEY-----";
    expect(normalizePem(mismatch)).toBe(mismatch);
    const incomplete = "-----BEGIN CERTIFICATE----- AAAA ".repeat(512);
    expect(normalizePem(incomplete)).toBe(incomplete);
    expect(
      normalizePem(`${incomplete}-----BEGIN CERTIFICATE----- BBBB -----END CERTIFICATE-----`),
    ).toBe("-----BEGIN CERTIFICATE-----\nBBBB\n-----END CERTIFICATE-----\n");
  });

  it("returns input unchanged when no PEM block is present", () => {
    expect(normalizePem("not-a-pem")).toBe("not-a-pem");
  });
});

describe("missingCredentials", () => {
  it("names a missing credential by its account and field", () => {
    expect(missingCredentials(ohgoFlowFeed, {})).toEqual(["us-oh-ohgo.api_key"]);
    expect(missingCredentials(ohgoFlowFeed, { "us-oh-ohgo.api_key": "k" })).toEqual([]);
  });

  it("lists what each auth kind needs", () => {
    expect(missingCredentials(authFeed(), {})).toEqual([]);
    expect(missingCredentials(authFeed({ kind: "none" }), {})).toEqual([]);
    expect(
      missingCredentials(authFeed({ kind: "query-key", param: "key", credential: "key" }), {}),
    ).toEqual(["xx-test-events.key"]);
    expect(
      missingCredentials(authFeed({ kind: "basic", user: "user", password: "pass" }), {}),
    ).toEqual(["xx-test-events.user", "xx-test-events.pass"]);
    expect(
      missingCredentials(
        authFeed({
          kind: "oauth2-client-credentials",
          tokenUrl: "https://t",
          clientId: "client_id",
          clientSecret: "client_secret",
        }),
        {},
      ),
    ).toEqual(["xx-test-events.client_id", "xx-test-events.client_secret"]);
    expect(
      missingCredentials(authFeed({ kind: "mtls", cert: "cert", key: "key", ca: "ca" }), {}),
    ).toEqual(["xx-test-events.cert", "xx-test-events.key"]);
  });

  it("never lists an optional field or a field with a default", () => {
    const auth = { kind: "query-key", param: "apikey", credential: "key" } as const;
    expect(
      missingCredentials(authFeed(auth, { key: field("Key", { default: "pub" }) }), {}),
    ).toEqual([]);
    expect(
      missingCredentials(authFeed(auth, { key: field("Key", { optional: true }) }), {}),
    ).toEqual([]);
  });

  it("includes credentials an endpoint names (e.g. a key embedded in a POST body)", () => {
    const feed = authFeed(
      undefined,
      { key: field("Key") },
      {
        endpoints: {
          main: { url: "https://x/", method: "POST", body: "<k>${key}</k>", cadenceSec: 60 },
        },
      },
    );
    expect(missingCredentials(feed, {})).toEqual(["xx-test-events.key"]);
    expect(missingCredentials(feed, { "xx-test-events.key": "x" })).toEqual([]);
  });

  it("a catalogue child needs its parent's", () => {
    const child = authFeed(
      { kind: "bearer", credential: "token" },
      {},
      {
        id: "xx-test-a1-events",
        parentSourceId: "xx-test-events",
      },
    );
    expect(missingCredentials(child, {})).toEqual(["xx-test-events.token"]);
  });
});

describe("makeAuthorizedFetch", () => {
  it("sends a keyless feed's request as it is", async () => {
    const init = { headers: { Accept: "application/json" } };
    for (const feed of [authFeed(), authFeed({ kind: "none" })]) {
      const { fn } = recorder();
      await makeAuthorizedFetch(feed, fn, {})("https://api.example.test/data", init);
      expect(fn).toHaveBeenCalledExactlyOnceWith("https://api.example.test/data", init);
    }
  });

  it("query-key appends the secret as a URL query parameter", async () => {
    const { fn, calls } = recorder();
    const feed = authFeed({ kind: "query-key", param: "key", credential: "key" });
    await makeAuthorizedFetch(feed, fn, { "xx-test-events.key": "secret123" })(
      "https://api.example/get/event",
    );
    expect(calls[0]!.url).toBe("https://api.example/get/event?key=secret123");
  });

  it("query-key falls back to the field's default, which a value of its own overrides", async () => {
    const feed = authFeed(
      { kind: "query-key", param: "apikey", credential: "key" },
      { key: field("Key", { default: "pub" }) },
    );
    const pub = recorder();
    await makeAuthorizedFetch(feed, pub.fn, {})("https://api.example/v1/events");
    expect(pub.calls[0]!.url).toBe("https://api.example/v1/events?apikey=pub");

    const own = recorder();
    await makeAuthorizedFetch(feed, own.fn, { "xx-test-events.key": "registered" })(
      "https://api.example/v1/events",
    );
    expect(own.calls[0]!.url).toBe("https://api.example/v1/events?apikey=registered");
  });

  it("a shared credential is its group's", async () => {
    const { fn, calls } = recorder();
    await makeAuthorizedFetch(ohgoFlowFeed, fn, { "us-oh-ohgo.api_key": "shared" })("https://o/x");
    expect(calls[0]!.url).toBe("https://o/x?api-key=shared");
  });

  it("header-key sets the configured header (with optional prefix)", async () => {
    const { fn, calls } = recorder();
    const feed = authFeed({
      kind: "header-key",
      header: "X-Api-Key",
      credential: "key",
      valuePrefix: "Token ",
    });
    await makeAuthorizedFetch(feed, fn, { "xx-test-events.key": "abc" })("https://api.example/");
    expect(header(calls[0]!.init, "X-Api-Key")).toBe("Token abc");
  });

  it("bearer and basic set the Authorization header", async () => {
    const r1 = recorder();
    await makeAuthorizedFetch(authFeed({ kind: "bearer", credential: "token" }), r1.fn, {
      "xx-test-events.token": "tok",
    })("https://x/");
    expect(header(r1.calls[0]!.init, "Authorization")).toBe("Bearer tok");

    const r2 = recorder();
    await makeAuthorizedFetch(authFeed({ kind: "basic", user: "user", password: "pass" }), r2.fn, {
      "xx-test-events.user": "user",
      "xx-test-events.pass": "pass",
    })("https://x/");
    expect(header(r2.calls[0]!.init, "Authorization")).toBe(
      `Basic ${Buffer.from("user:pass").toString("base64")}`,
    );
  });

  const pemEnv = {
    "xx-test-events.cert": "-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----",
    "xx-test-events.key": "-----BEGIN PRIVATE KEY-----\ny\n-----END PRIVATE KEY-----",
  };

  it("mtls builds an undici Agent dispatcher and routes via undici's fetch (not the base fetch)", async () => {
    undiciFetchMock.mockReset();
    undiciFetchMock.mockResolvedValue(new Response("ok"));
    const { fn } = recorder();
    // Public IP literal so the (now guard-wrapped) fetch resolves it locally, no network.
    await makeAuthorizedFetch(
      authFeed({ kind: "mtls", cert: "cert", key: "key" }),
      fn,
      pemEnv,
    )("https://93.184.216.34/pull");
    expect(undiciFetchMock).toHaveBeenCalledTimes(1);
    const init = undiciFetchMock.mock.calls[0]![1] as { dispatcher?: unknown };
    expect(init?.dispatcher).toBeDefined();
    // the injected base fetch (Node's global) must NOT be used for mtls
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    [{ maxResponseBytes: 4 }, /exceeded 4 bytes/],
    [{ budget: { maxBytes: 4, deadlineSec: 1 } }, /endpoint byte budget/],
    [{ budget: { maxBytes: 100, deadlineSec: 0.02 } }, /endpoint budget deadline/],
  ] as const)("enforces %j on the pinned mTLS transport", async (limits, error) => {
    const body =
      "budget" in limits && limits.budget.deadlineSec < 1 ? new ReadableStream() : "oversized";
    undiciFetchMock.mockReset().mockResolvedValue(new Response(body));
    const feed = authFeed(
      { kind: "mtls", cert: "cert", key: "key" },
      {},
      {
        endpoints: { main: { url: "https://93.184.216.34/data", cadenceSec: 300, ...limits } },
      },
    );
    const base = recorder().fn;
    await expect(
      fetchEndpoint(feed, "main", base, { credentials: pemEnv, state: createFetchState() }),
    ).rejects.toThrow(error);
    expect(undiciFetchMock.mock.calls[0]?.[1].dispatcher).toBeDefined();
    expect(base).not.toHaveBeenCalled();
  });

  it("retries unsolicited 304 on mTLS without sending validators or the certificate to the follow target", async () => {
    undiciFetchMock
      .mockReset()
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(Response.json({ target: "https://cdn.test/data" }));
    const feed = authFeed(
      { kind: "mtls", cert: "cert", key: "key" },
      {},
      {
        rawRetention: "none",
        endpoints: {
          main: {
            url: "https://93.184.216.34/data",
            cadenceSec: 300,
            follow: { path: "target" },
            headers: { "If-None-Match": "old" },
          },
        },
      },
    );
    const base = recorder("fresh");
    const result = await fetchEndpoint(feed, "main", base.fn, {
      credentials: pemEnv,
      state: createFetchState(),
    });
    expect(result.status === "fetched" && result.buffers.map(String)).toEqual(["fresh"]);
    expect(undiciFetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of undiciFetchMock.mock.calls) {
      expect(init.dispatcher).toBeDefined();
      expect(header(init, "If-None-Match")).toBeNull();
    }
    expect(base.calls.map((c) => c.url)).toEqual(["https://cdn.test/data"]);
    expect(base.calls[0]?.init).not.toHaveProperty("dispatcher");
  });

  it.each([
    ["a header", { kind: "header-key", header: "X-Api-Key", credential: "key" }],
    ["the query", { kind: "query-key", param: "key", credential: "key" }],
    ["the address alone", undefined],
  ] as const)(
    "sends no credential in %s over plain HTTP, wherever a link leads",
    async (_, auth) => {
      const base = vi.fn(async () => new Response("ok"));
      const endpoints = { main: { url: "https://api.test/?k=${key}", cadenceSec: 60 } };
      const feed = catalogFeed({
        ...(auth ? { auth } : {}),
        endpoints,
        credentials: { key: { title: "Key" } },
      });
      const send = makeAuthorizedFetch(feed, base as never, { "xx-test-events.key": "s3cret" });
      await expect(send("http://api.test/next")).rejects.toThrow(/over HTTPS only/);
      expect(base).not.toHaveBeenCalled();
      await send("https://api.test/next");
      expect(base).toHaveBeenCalledOnce();
      // A feed without one is asked wherever its publisher answers.
      await makeAuthorizedFetch(catalogFeed(), base as never, {})("http://api.test/");
      expect(base).toHaveBeenCalledTimes(2);
    },
  );

  it("mtls routes through the egress guard, rejecting a redirect to the metadata IP", async () => {
    undiciFetchMock.mockReset();
    undiciFetchMock.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
      }),
    );
    const authed = makeAuthorizedFetch(
      authFeed({ kind: "mtls", cert: "cert", key: "key" }),
      recorder().fn,
      pemEnv,
    );
    // Public IP literal so the guard's DNS check resolves it locally, no network.
    await expect(authed("https://93.184.216.34/")).rejects.toThrow(/internal\/private/);
  });

  it("throws when a required static secret is missing", () => {
    expect(() =>
      makeAuthorizedFetch(authFeed({ kind: "bearer", credential: "token" }), recorder().fn, {}),
    ).toThrow(/missing credential xx-test-events\.token/);
  });

  it("oauth2 fetches a token once, caches it, and sends it as a bearer", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fn = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, init });
      if (url === "https://token/") {
        return new Response(JSON.stringify({ access_token: "AT", expires_in: 3600 }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const feed = authFeed({
      kind: "oauth2-client-credentials",
      tokenUrl: "https://token/",
      clientId: "client_id",
      clientSecret: "client_secret",
    });
    const authed = makeAuthorizedFetch(
      feed,
      fn,
      { "xx-test-events.client_id": "id", "xx-test-events.client_secret": "sec" },
      () => 1_000,
    );
    await authed("https://data/1");
    await authed("https://data/2");

    const tokenCalls = calls.filter((c) => c.url === "https://token/");
    expect(tokenCalls).toHaveLength(1); // cached: only one token request
    expect(String(tokenCalls[0]!.init?.body)).toContain("client_id=id");
    const dataCalls = calls.filter((c) => c.url.startsWith("https://data/"));
    expect(dataCalls).toHaveLength(2);
    expect(header(dataCalls[0]!.init, "Authorization")).toBe("Bearer AT");
    expect(header(dataCalls[1]!.init, "Authorization")).toBe("Bearer AT");
  });
});
