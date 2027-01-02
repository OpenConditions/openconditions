import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createSecureServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  assertPublicUrl,
  assertResolvesToPublicIp,
  boundedGunzip,
  DEFAULT_MAX_FEED_BYTES,
  type DispatchGate,
  guardedFetch,
  guardOptionsFromEnv,
  isPublicUrl,
  type LookupAddress,
  type LookupFn,
  maxFeedBytes,
  parseAllowedHosts,
  resolvePublicIps,
} from "../egress.js";
import { impersonatingFetch } from "../impersonate.js";

describe("assertPublicUrl", () => {
  it("accepts ordinary public https/http URLs", () => {
    expect(() => assertPublicUrl("https://example.com")).not.toThrow();
    // an existing keyless road feed that legitimately serves over http:
    expect(() => assertPublicUrl("http://opendata.ndw.nu/some/path")).not.toThrow();
  });

  it("rejects the cloud-metadata endpoint and other private/loopback addresses", () => {
    expect(() => assertPublicUrl("http://169.254.169.254/latest/meta-data")).toThrow(
      /internal\/private/,
    );
    expect(() => assertPublicUrl("http://127.0.0.1")).toThrow(/internal\/private/);
    expect(() => assertPublicUrl("http://10.1.2.3")).toThrow(/internal\/private/);
    expect(() => assertPublicUrl("http://[::1]")).toThrow(/internal\/private/);
    expect(() => assertPublicUrl("http://localhost:8080")).toThrow(/internal\/private/);
  });

  it("rejects the full fe80::/10 link-local range, not just the fe80: prefix", () => {
    // fea0:: falls inside fe80::/10 (second byte 0x80-0xbf) but outside the fe80:/fe8/fe9 prefixes.
    expect(() => assertPublicUrl("http://[fea0::1]")).toThrow(/internal\/private/);
  });

  it("rejects non-http(s) schemes", () => {
    expect(() => assertPublicUrl("ftp://example.com")).toThrow(/HTTP\(S\)/);
    expect(() => assertPublicUrl("file:///etc/passwd")).toThrow(/HTTP\(S\)/);
  });

  it("isPublicUrl mirrors assertPublicUrl without throwing", () => {
    expect(isPublicUrl("https://example.com")).toBe(true);
    expect(isPublicUrl("http://169.254.169.254")).toBe(false);
    expect(isPublicUrl("not a url")).toBe(false);
  });
});

const fakeLookup =
  (addresses: LookupAddress[]): LookupFn =>
  async () =>
    addresses;

describe("assertResolvesToPublicIp", () => {
  it("rejects a hostname that resolves to a private IPv4 (DNS rebinding)", async () => {
    await expect(
      assertResolvesToPublicIp(
        "evil.example.com",
        fakeLookup([{ address: "10.0.0.5", family: 4 }]),
      ),
    ).rejects.toThrow(/private IP/);
  });

  it("rejects the metadata IP even reached via DNS", async () => {
    await expect(
      assertResolvesToPublicIp(
        "meta.evil",
        fakeLookup([{ address: "169.254.169.254", family: 4 }]),
      ),
    ).rejects.toThrow(/private IP/);
  });

  it("rejects a hostname resolving to IPv6 loopback", async () => {
    await expect(
      assertResolvesToPublicIp("evil6", fakeLookup([{ address: "::1", family: 6 }])),
    ).rejects.toThrow(/private IP/);
  });

  it("accepts a hostname resolving only to public addresses", async () => {
    await expect(
      assertResolvesToPublicIp(
        "ok.example.com",
        fakeLookup([{ address: "93.184.216.34", family: 4 }]),
      ),
    ).resolves.toBeUndefined();
  });

  it("throws when no records resolve", async () => {
    await expect(assertResolvesToPublicIp("nx", fakeLookup([]))).rejects.toThrow(/No DNS records/);
  });

  it("rejects a hostname resolving into the fe80::/10 range beyond the fe80: prefix", async () => {
    await expect(
      assertResolvesToPublicIp("evil-linklocal", fakeLookup([{ address: "fea0::1", family: 6 }])),
    ).rejects.toThrow(/private IP/);
  });
});

describe("resolvePublicIps", () => {
  it("returns the validated addresses when all are public", async () => {
    const addrs = [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ];
    await expect(resolvePublicIps("ok.example.com", fakeLookup(addrs))).resolves.toEqual(addrs);
  });

  it("throws when any address is private", async () => {
    await expect(
      resolvePublicIps(
        "evil.example.com",
        fakeLookup([
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ]),
      ),
    ).rejects.toThrow(/private IP/);
  });

  it("throws when no records resolve", async () => {
    await expect(resolvePublicIps("nx", fakeLookup([]))).rejects.toThrow(/No DNS records/);
  });

  it("returns private addresses (no rejection) when allowPrivate is set", async () => {
    const addrs = [{ address: "172.18.0.13", family: 4 }];
    await expect(
      resolvePublicIps("overpass", fakeLookup(addrs), { allowPrivate: true }),
    ).resolves.toEqual(addrs);
    // Same host is still rejected without the flag.
    await expect(resolvePublicIps("overpass", fakeLookup(addrs))).rejects.toThrow(/private IP/);
  });
});

describe("allowlist (parseAllowedHosts + assertPublicUrl)", () => {
  it("parses a comma-separated, case-normalized host list; empty/unset → undefined", () => {
    expect(parseAllowedHosts("Overpass, nominatim ,")).toEqual(new Set(["overpass", "nominatim"]));
    expect(parseAllowedHosts(undefined)).toBeUndefined();
    expect(parseAllowedHosts("")).toBeUndefined();
    expect(parseAllowedHosts("  ")).toBeUndefined();
  });

  it("guardOptionsFromEnv reads OPENCONDITIONS_EGRESS_ALLOWED_HOSTS", () => {
    expect(
      guardOptionsFromEnv({
        OPENCONDITIONS_EGRESS_ALLOWED_HOSTS: "overpass",
      } as unknown as NodeJS.ProcessEnv).allowedHosts,
    ).toEqual(new Set(["overpass"]));
    expect(guardOptionsFromEnv({} as unknown as NodeJS.ProcessEnv).allowedHosts).toBeUndefined();
  });

  it("assertPublicUrl lets an allowlisted host bypass the private-range check, keeping scheme", () => {
    const allow = new Set(["overpass"]);
    expect(() => assertPublicUrl("http://overpass/api/interpreter", allow)).not.toThrow();
    expect(() => assertPublicUrl("http://OVERPASS/x", allow)).not.toThrow(); // case-insensitive
    // A non-allowlisted private host is still rejected.
    expect(() => assertPublicUrl("http://127.0.0.1", allow)).toThrow(/internal\/private/);
    // The scheme check still applies to an allowlisted host.
    expect(() => assertPublicUrl("file:///etc/passwd", allow)).toThrow(/HTTP\(S\)/);
  });
});

// A public IPv4 literal as the initial host so the default DNS lookup resolves
// the literal locally (no network) and passes assertResolvesToPublicIp.
const PUBLIC = "http://93.184.216.34/";
const OPTS = { maxBytes: 1_000, timeoutMs: 1_000, maxRedirects: 3 };

describe("guardedFetch", () => {
  it.each([
    ["regol-server", "http://openmapx-regol-server:8080"],
    ["overpass", "http://openmapx-overpass:80"],
  ])("admits only a direct interpreter request for the matching %s grant", async (engine, base) => {
    const url = `${base}/api/interpreter`;
    const lookup = fakeLookup([{ address: "172.18.0.13", family: 4 }]);
    const opts = guardOptionsFromEnv({ OPENMAPX_OSM_QUERY_ENGINE: engine, OVERPASS_URLS: base });
    const fetch = (async () => new Response("osm")) as typeof globalThis.fetch;
    const request = guardedFetch(fetch, opts, {}, lookup);
    expect(await (await request(url, { method: "POST" })).text()).toBe("osm");
    expect(
      guardOptionsFromEnv({ OPENMAPX_OSM_QUERY_ENGINE: engine, OVERPASS_URL: base })
        .osmQueryInterpreters,
    ).toBeUndefined();
    await expect(request(url)).rejects.toThrow(/private IP/);
    await expect(request(`${base}/other`, { method: "POST" })).rejects.toThrow(/private IP/);
    for (const marker of [undefined, "none", engine === "overpass" ? "regol-server" : "overpass"]) {
      const ungranted = guardOptionsFromEnv({
        OVERPASS_URLS: base,
        OPENMAPX_OSM_QUERY_ENGINE: marker,
      });
      await expect(
        guardedFetch(fetch, ungranted, {}, lookup)(url, { method: "POST" }),
      ).rejects.toThrow(/private IP/);
    }
    const redirect = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: PUBLIC },
      })) as typeof globalThis.fetch;
    await expect(guardedFetch(redirect, opts, {}, lookup)(url, { method: "POST" })).rejects.toThrow(
      /redirect refused/,
    );
  });

  it("admits only listed local interpreters on a managed install", async () => {
    const env = {
      OPENMAPX_OSM_QUERY_ENGINE: "overpass",
      OVERPASS_URLS: "http://openmapx-overpass:80,http://openmapx-regol-server:8080",
    };
    const lookup = fakeLookup([{ address: "172.18.0.13", family: 4 }]);
    const fetch = (async () => new Response("osm")) as typeof globalThis.fetch;
    const post = (url: string, settings: NodeJS.ProcessEnv = env) =>
      guardedFetch(
        fetch,
        guardOptionsFromEnv(settings),
        {},
        lookup,
      )(`${url}/api/interpreter`, { method: "POST" });
    const regol = "http://openmapx-regol-server:8080";
    expect(await (await post(regol)).text()).toBe("osm");
    await expect(
      post(regol, { ...env, OVERPASS_URLS: "http://openmapx-overpass:80" }),
    ).rejects.toThrow(/private IP/);
    await expect(post(regol, { OVERPASS_URLS: env.OVERPASS_URLS })).rejects.toThrow(/private IP/);
    await expect(post("https://overpass-api.de")).rejects.toThrow(/private IP/);
    await expect(
      post("http://other", { ...env, OVERPASS_URLS: `${env.OVERPASS_URLS},http://other` }),
    ).rejects.toThrow(/private IP/);
  });

  it("honors redirect:error before following an otherwise public hop", async () => {
    const calls: string[] = [];
    const base = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return calls.length === 1
        ? new Response(null, {
            status: 302,
            headers: { location: "http://93.184.216.99/resource.png" },
          })
        : new Response("third party");
    }) as typeof fetch;
    await expect(guardedFetch(base, OPTS)(PUBLIC, { redirect: "error" })).rejects.toThrow(
      "redirect refused",
    );
    expect(calls).toEqual([PUBLIC]);
  });
  it("rejects a redirect that points at the metadata IP", async () => {
    const base = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
      })) as unknown as typeof fetch;
    await expect(guardedFetch(base, OPTS)(PUBLIC)).rejects.toThrow(/internal\/private/);
  });

  it("reaches an allowlisted host that resolves to a private IP", async () => {
    const base = (async () => new Response("osm", { status: 200 })) as unknown as typeof fetch;
    const opts = { ...OPTS, allowedHosts: new Set(["overpass"]) };
    const res = await guardedFetch(
      base,
      opts,
      {},
      fakeLookup([{ address: "172.18.0.13", family: 4 }]),
    )("http://overpass/api/interpreter");
    expect(await res.text()).toBe("osm");
  });

  it("still rejects a redirect from an allowlisted host to a NON-allowlisted private host", async () => {
    const base = (async (input: string | URL | Request) => {
      if (String(input) === "http://overpass/") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
        });
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const opts = { ...OPTS, allowedHosts: new Set(["overpass"]) };
    await expect(
      guardedFetch(
        base,
        opts,
        {},
        fakeLookup([{ address: "172.18.0.13", family: 4 }]),
      )("http://overpass/"),
    ).rejects.toThrow(/internal\/private/);
  });

  it.each<{
    name: string;
    start: string;
    headers?: Record<string, string>;
    expected: Record<string, string>;
  }>([
    {
      name: "follows a public redirect without init",
      start: PUBLIC,
      headers: undefined,
      expected: {},
    },
    {
      name: "strips Authorization across hosts",
      start: "http://93.184.216.99/",
      headers: { Authorization: "Bearer SEKRET" },
      expected: {},
    },
    {
      name: "keeps only content-neutral headers across hosts",
      start: "http://93.184.216.99/",
      headers: {
        "X-Api-Key": "SEKRET",
        AccountKey: "SEKRET2",
        Accept: "application/json",
        "User-Agent": "OpenConditions",
      },
      expected: { accept: "application/json", "user-agent": "OpenConditions" },
    },
    {
      name: "preserves Authorization on the same host",
      start: PUBLIC,
      headers: { Authorization: "Bearer SEKRET" },
      expected: { authorization: "Bearer SEKRET" },
    },
  ])("$name", async ({ start, headers, expected }) => {
    const target = "http://93.184.216.34/next";
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const request = guardedFetch(async (input, init) => {
      seen.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers)) });
      return String(input) === start
        ? new Response(null, { status: 302, headers: { location: target } })
        : new Response("ok");
    }, OPTS);
    const res = headers ? await request(start, { headers }) : await request(start);
    expect(await res.text()).toBe("ok");
    expect(seen).toEqual([
      { url: start, headers: Object.fromEntries(new Headers(headers)) },
      { url: target, headers: expected },
    ]);
  });

  it("refuses to replay a request body to another host, and follows it on the same host", async () => {
    const seen: string[] = [];
    const redirecting = (location: string) =>
      (async (input: string | URL | Request) => {
        seen.push(String(input));
        if (seen.length === 1) {
          return new Response(null, { status: 307, headers: { location } });
        }
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch;
    const token = { method: "POST", body: "grant_type=client_credentials&client_secret=SEKRET" };
    await expect(
      guardedFetch(redirecting("http://93.184.216.34/token"), OPTS)("http://93.184.216.99/", token),
    ).rejects.toThrow(/body/);
    expect(seen).toEqual(["http://93.184.216.99/"]);
    seen.length = 0;
    await expect(
      guardedFetch(redirecting("http://93.184.216.34/token"), OPTS)(
        "https://93.184.216.34/",
        token,
      ),
    ).rejects.toThrow(/unencrypted/);
    seen.length = 0;
    const res = await guardedFetch(redirecting("http://93.184.216.34/next"), OPTS)(PUBLIC, token);
    expect(await res.text()).toBe("ok");
  });

  it("follows no redirect from https to http, whoever it leads to and whatever goes along", async () => {
    for (const target of ["http://93.184.216.34/next", "http://93.184.216.99/next"]) {
      const seen: string[] = [];
      const base = (async (input: string | URL | Request) => {
        seen.push(String(input));
        return new Response(null, { status: 302, headers: { location: target } });
      }) as unknown as typeof fetch;
      await expect(guardedFetch(base, OPTS)("https://93.184.216.34/")).rejects.toThrow(
        `redirect 302 would go on unencrypted: ${target}`,
      );
      expect(seen).toEqual(["https://93.184.216.34/"]);
    }
  });

  it("follows a 301 after a POST to another host as a GET without the body, as fetch does", async () => {
    const seen: { url: string; method?: string; body?: unknown; headers: string[] }[] = [];
    const base = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        method: init?.method,
        body: init?.body,
        headers: [...new Headers(init?.headers).keys()],
      });
      if (seen.length === 1) {
        return new Response(null, {
          status: 301,
          headers: { location: "http://93.184.216.34/moved" },
        });
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await guardedFetch(base, OPTS)("http://93.184.216.99/", {
      method: "POST",
      body: "client_secret=SEKRET",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Language": "en",
      },
    });
    expect(await res.text()).toBe("ok");
    // The body's own headers go with the body.
    expect(seen[1]).toEqual({
      url: "http://93.184.216.34/moved",
      method: "GET",
      body: undefined,
      headers: ["accept"],
    });
  });

  it("aborts a body that streams past maxBytes", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(5_000)));
        controller.close();
      },
    });
    const base = (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
    const res = await guardedFetch(base, { ...OPTS, maxBytes: 100 })(PUBLIC);
    await expect(res.arrayBuffer()).rejects.toThrow(/exceeded/);
  });

  it("fires the timeout via the injected AbortSignal", async () => {
    const base = (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    await expect(guardedFetch(base, { ...OPTS, timeoutMs: 10 })(PUBLIC)).rejects.toThrow();
  });

  it("stops after too many redirects", async () => {
    const base = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://93.184.216.34/loop" },
      })) as unknown as typeof fetch;
    await expect(guardedFetch(base, { ...OPTS, maxRedirects: 2 })(PUBLIC)).rejects.toThrow(
      /too many redirects/,
    );
  });

  it("reaches the base fetch for a bracketed public IPv6-literal URL (DNS check strips brackets)", async () => {
    const base = (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    const res = await guardedFetch(base, OPTS)("http://[2606:2800:220:1:248:1893:25c8:1946]/");
    expect(await res.text()).toBe("ok");
  });

  it("pins the connection: passes an undici dispatcher built from the validated IP", async () => {
    const seen: { dispatcher?: unknown } = {};
    const base = (async (_input: string | URL | Request, init?: RequestInit) => {
      seen.dispatcher = (init as { dispatcher?: unknown }).dispatcher;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await guardedFetch(
      base,
      OPTS,
      {},
      fakeLookup([{ address: "93.184.216.34", family: 4 }]),
    )("https://rebind.example.com/");
    expect(await res.text()).toBe("ok");
    // undici's Agent exposes a `dispatch` method — a plain object would not.
    expect(seen.dispatcher).toBeDefined();
    expect(typeof (seen.dispatcher as { dispatch?: unknown }).dispatch).toBe("function");
  });

  it.each([
    { host: "pinned.example.test", addresses: [{ address: "127.0.0.1", family: 4 }], body: "ok" },
    // The listener binds IPv4 only, so the first connection to ::1 is refused.
    {
      host: "fallback.test",
      addresses: [
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ],
      body: "second address",
    },
  ])(
    "dials the validated addresses for $host while preserving Host",
    async ({ host, addresses, body }) => {
      let receivedHost: string | undefined;
      const server = createServer((req, res) => {
        receivedHost = req.headers.host;
        res.writeHead(200).end(body);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      try {
        const res = await guardedFetch(
          undefined,
          { ...OPTS, timeoutMs: 5_000, allowedHosts: new Set([host]) },
          {},
          fakeLookup(addresses),
        )(`http://${host}:${port}/`);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(body);
        expect(receivedHost).toBe(`${host}:${port}`);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it("asks for HTTP/1.1 even from a server that offers HTTP/2", async () => {
    // An HTTP/2 publisher resets a stream whose window stays full while a
    // long parse blocks the event loop; HTTP/1.1 leaves the bytes waiting in
    // TCP. The server answers with the protocol it was asked over.
    const dir = mkdtempSync(join(tmpdir(), "egress-h2-"));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=h2.test",
        "-addext",
        "subjectAltName=DNS:h2.test",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    const server = createSecureServer(
      {
        key: readFileSync(join(dir, "key.pem")),
        cert: readFileSync(join(dir, "cert.pem")),
        allowHTTP1: true,
      },
      (req, res) => res.end(req.httpVersion),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const rejectUnauthorized = process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
    process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0";
    try {
      const res = await guardedFetch(
        undefined,
        { ...OPTS, timeoutMs: 5_000, allowedHosts: new Set(["h2.test"]) },
        {},
        fakeLookup([{ address: "127.0.0.1", family: 4 }]),
      )(`https://h2.test:${port}/`);
      expect(await res.text()).toBe("1.1");
    } finally {
      if (rejectUnauthorized === undefined) delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
      else process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = rejectUnauthorized;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dials only addresses that passed validation", async () => {
    const base = vi.fn(async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    await expect(
      guardedFetch(
        base,
        OPTS,
        {},
        fakeLookup([
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ]),
      )("https://rebind.example.com/"),
    ).rejects.toThrow(/private IP/);
    expect(base).not.toHaveBeenCalled();
  });

  it("rejects before opening a socket when the hostname resolves to a private IP", async () => {
    const base = vi.fn(async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    await expect(
      guardedFetch(
        base,
        OPTS,
        {},
        fakeLookup([{ address: "10.0.0.5", family: 4 }]),
      )("https://rebind.example.com/"),
    ).rejects.toThrow(/private IP/);
    expect(base).not.toHaveBeenCalled();
  });

  it("guardOptionsFromEnv reads the caps with sane defaults", () => {
    expect(guardOptionsFromEnv({})).toEqual({
      maxBytes: DEFAULT_MAX_FEED_BYTES,
      timeoutMs: 60_000,
      maxRedirects: 5,
    });
    // The default must clear the largest default-enabled feed: NDW's site table
    // decompresses to ~373 MiB, so the cap has to sit comfortably above it.
    expect(DEFAULT_MAX_FEED_BYTES).toBe(512 * 1024 * 1024);
    expect(DEFAULT_MAX_FEED_BYTES).toBeGreaterThan(390 * 1024 * 1024);
    expect(
      guardOptionsFromEnv({
        OPENCONDITIONS_MAX_FEED_BYTES: "1024",
        OPENCONDITIONS_FETCH_TIMEOUT_MS: "",
      }).maxBytes,
    ).toBe(1024);
  });

  it("maxFeedBytes is the one byte cap every reader applies", () => {
    expect(maxFeedBytes({})).toBe(DEFAULT_MAX_FEED_BYTES);
    expect(maxFeedBytes({ OPENCONDITIONS_MAX_FEED_BYTES: "" })).toBe(DEFAULT_MAX_FEED_BYTES);
    expect(maxFeedBytes({ OPENCONDITIONS_MAX_FEED_BYTES: "lots" })).toBe(DEFAULT_MAX_FEED_BYTES);
    expect(maxFeedBytes({ OPENCONDITIONS_MAX_FEED_BYTES: "2048" })).toBe(2048);
    const env = { OPENCONDITIONS_MAX_FEED_BYTES: "4096" };
    expect(guardOptionsFromEnv(env).maxBytes).toBe(maxFeedBytes(env));
  });
});

describe("boundedGunzip", () => {
  it("throws on a gzip bomb instead of buffering the whole expansion", async () => {
    const bomb = gzipSync(Buffer.alloc(50_000, 0)); // ~tiny gzip, expands to 50k
    await expect(boundedGunzip(bomb, 1_000)).rejects.toThrow(/exceeded/);
  });

  it("returns the decompressed bytes when under the cap", async () => {
    const raw = gzipSync(Buffer.from("hello world"));
    const out = await boundedGunzip(raw, 1_000);
    expect(out.toString("utf8")).toBe("hello world");
  });
});

describe("guardedFetch lifetime", () => {
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const options = { maxBytes: 1000, timeoutMs: 25, maxRedirects: 3 };

  it("times out stalled DNS before opening a connection", async () => {
    const base = vi.fn();
    await expect(
      guardedFetch(base, options, {}, () => new Promise(() => {}))("https://example.test/feed"),
    ).rejects.toThrow(/timed out/);
    expect(base).not.toHaveBeenCalled();
  });

  it("cancels a body that stalls after successful headers and permits the next fetch", async () => {
    const cancel = vi.fn();
    let calls = 0;
    const base = (async () =>
      ++calls === 1
        ? new Response(new ReadableStream({ cancel }))
        : new Response("recovered")) as typeof fetch;
    const fetch = guardedFetch(base, options, {}, lookup);
    const res = await fetch("https://example.test/feed");
    await expect(res.text()).rejects.toThrow(/timed out/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(await (await fetch("https://example.test/feed")).text()).toBe("recovered");
  });

  it("preserves caller cancellation after headers", async () => {
    const caller = new AbortController();
    const cancel = vi.fn();
    const base = (async () => new Response(new ReadableStream({ cancel }))) as typeof fetch;
    const res = await guardedFetch(
      base,
      options,
      {},
      lookup,
    )("https://example.test/feed", {
      signal: caller.signal,
    });
    caller.abort(new Error("caller stopped"));
    await expect(res.text()).rejects.toThrow("caller stopped");
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("the dispatch gate", () => {
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const limits = { maxBytes: 1000, timeoutMs: 200, maxRedirects: 3 };

  /** A gate that notes each request it lets through and how it ended. */
  function recorder(refuseAfter = Number.POSITIVE_INFINITY) {
    const log: string[] = [];
    let passed = 0;
    const dispatch: DispatchGate = async ({ host, timeoutMs }) => {
      expect(timeoutMs).toBeGreaterThan(0);
      expect(timeoutMs).toBeLessThanOrEqual(limits.timeoutMs);
      if (passed >= refuseAfter) throw new Error("superseded");
      passed += 1;
      log.push(`pass ${host}`);
      return (response) => log.push(`end ${host} ${response?.status ?? "without an answer"}`);
    };
    return { log, dispatch };
  }

  it("is passed before every hop, and told of each end by itself", async () => {
    const { log, dispatch } = recorder();
    const base = (async (url: string) => {
      log.push(`send ${new URL(url).host}`);
      return url.includes("/first")
        ? new Response(null, { status: 302, headers: { location: "https://b.test/second" } })
        : new Response("data");
    }) as unknown as typeof fetch;
    const res = await guardedFetch(
      base,
      { ...limits, dispatch },
      {},
      lookup,
    )("https://a.test/first");
    expect(log).toEqual([
      "pass a.test",
      "send a.test",
      "end a.test 302",
      "pass b.test",
      "send b.test",
    ]);
    // It is under way until its body was read.
    expect(await res.text()).toBe("data");
    expect(log.at(-1)).toBe("end b.test 200");
  });

  it("keeps a refused hop from being sent, the first or a later one", async () => {
    for (const refuseAfter of [0, 1]) {
      const { dispatch } = recorder(refuseAfter);
      const base = vi.fn(
        async () => new Response(null, { status: 307, headers: { location: "https://b.test/" } }),
      ) as unknown as typeof fetch;
      await expect(
        guardedFetch(base, { ...limits, dispatch }, {}, lookup)("https://a.test/"),
      ).rejects.toThrow("superseded");
      expect(base).toHaveBeenCalledTimes(refuseAfter);
    }
  });

  it("does not count the wait for a reservation as the publisher's time, and bounds it", async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const sent = vi.fn(async () => new Response("data")) as unknown as typeof fetch;
    const timed = { ...limits, timeoutMs: 60 };
    const slow: DispatchGate = async ({ timeoutMs }) => {
      await wait(40);
      return () => void timeoutMs;
    };
    const redirected = vi.fn(async (url: string) =>
      url.endsWith("/2")
        ? new Response("data")
        : new Response(null, { status: 302, headers: { location: "https://a.test/2" } }),
    ) as unknown as typeof fetch;
    const res = await guardedFetch(
      redirected,
      { ...timed, dispatch: slow },
      {},
      lookup,
    )("https://a.test/1");
    expect(await res.text()).toBe("data");

    const ended = vi.fn();
    const stuck: DispatchGate = async () => {
      await wait(100);
      return ended;
    };
    await expect(
      guardedFetch(sent, { ...timed, dispatch: stuck }, {}, lookup)("https://a.test/"),
    ).rejects.toThrow("reservation timed out after 60ms");
    expect(sent).not.toHaveBeenCalled();
    // What was reserved too late is given back: nothing was sent under it.
    await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
  });

  it("is not told of an end nobody saw: a deadline or a cancellation before any answer", async () => {
    const silent = (() => new Promise(() => {})) as unknown as typeof fetch;
    const timed = recorder();
    await expect(
      guardedFetch(
        silent,
        { ...limits, timeoutMs: 20, dispatch: timed.dispatch },
        {},
        lookup,
      )("https://a.test/"),
    ).rejects.toThrow(/timed out/);
    expect(timed.log).toEqual(["pass a.test"]);

    const stopped = recorder();
    const caller = new AbortController();
    const held = guardedFetch(
      silent,
      { ...limits, dispatch: stopped.dispatch },
      {},
      lookup,
    )("https://a.test/", { signal: caller.signal });
    await vi.waitFor(() => expect(stopped.log).toEqual(["pass a.test"]));
    caller.abort(new Error("stopped"));
    await expect(held).rejects.toThrow("stopped");
    expect(stopped.log).toEqual(["pass a.test"]);
  });

  it("is told of the end of an answer that was cut off: its connection is closed", async () => {
    const stalled = (async () => new Response(new ReadableStream({}))) as unknown as typeof fetch;
    const { log, dispatch } = recorder();
    const late = await guardedFetch(
      stalled,
      { ...limits, timeoutMs: 20, dispatch },
      {},
      lookup,
    )("https://a.test/");
    expect(log).toEqual(["pass a.test"]);
    await expect(late.text()).rejects.toThrow(/timed out/);
    expect(log).toEqual(["pass a.test", "end a.test 200"]);
  });

  it("is told of a connection that failed and of a body its reader gave up", async () => {
    const refused = recorder();
    await expect(
      guardedFetch(
        (async () => {
          throw new TypeError("fetch failed");
        }) as unknown as typeof fetch,
        { ...limits, dispatch: refused.dispatch },
        {},
        lookup,
      )("https://a.test/"),
    ).rejects.toThrow("fetch failed");
    expect(refused.log).toEqual(["pass a.test", "end a.test without an answer"]);

    const dropped = recorder();
    const res = await guardedFetch(
      (async () => new Response("no", { status: 500 })) as unknown as typeof fetch,
      { ...limits, dispatch: dropped.dispatch },
      {},
      lookup,
    )("https://a.test/");
    await res.body?.cancel();
    expect(dropped.log).toEqual(["pass a.test", "end a.test 500"]);
  });

  it("sees the end of a refusal that nobody reads or gives up", async () => {
    const { log, dispatch } = recorder();
    const answering = (body: BodyInit) =>
      guardedFetch(
        (async () => new Response(body, { status: 500 })) as unknown as typeof fetch,
        { ...limits, maxBytes: 10_000_000, dispatch },
        {},
        lookup,
      )("https://a.test/");
    const res = await answering("no");
    await vi.waitFor(() => expect(log).toEqual(["pass a.test", "end a.test 500"]));
    expect(await res.text()).toBe("no");

    // One that is no message is not taken in for it.
    let taken = 0;
    const endless = await answering(
      new ReadableStream({
        pull(stream) {
          taken += 10_000;
          stream.enqueue(new Uint8Array(10_000));
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(taken).toBeLessThan(200_000);
    await endless.body?.cancel();
  });

  it("stands before a browser-like client as well", async () => {
    const { log, dispatch } = recorder(1);
    const client = {
      fetch: vi.fn(async () => ({
        status: 302,
        headers: new Headers({ location: "https://b.test/" }),
        body: null,
      })),
    };
    const connect = { client: impersonatingFetch(client) };
    await expect(
      guardedFetch(undefined, { ...limits, dispatch }, connect, lookup)("https://a.test/"),
    ).rejects.toThrow("superseded");
    expect(client.fetch).toHaveBeenCalledOnce();
    expect(log).toEqual(["pass a.test", "end a.test 302"]);
  });
});
