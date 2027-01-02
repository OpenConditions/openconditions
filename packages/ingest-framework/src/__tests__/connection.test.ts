import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import type { SlotDescriptor } from "@openconditions/importer-contract";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type GuardedConnectOptions, guardedFetch, withConnection } from "../egress.js";
import { createFetchState, fetchEndpoint } from "../fetch.js";
import type { ImpersonationClient } from "../impersonate.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

const loopback = async () => [{ address: "127.0.0.1", family: 4 }];
const options = {
  maxBytes: 1_000,
  timeoutMs: 5_000,
  maxRedirects: 3,
  allowedHosts: new Set(["feed.test"]),
};
let feed: Server;
let other: Server;
let pem: { cert: string; key: string };

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "connection-"));
  const [keyFile, certFile] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"];
  const names = ["-subj", "/CN=feed.test", "-addext", "subjectAltName=DNS:feed.test"];
  execFileSync("openssl", [...request, ...names, "-keyout", keyFile, "-out", certFile], {
    stdio: "ignore",
  });
  pem = { key: readFileSync(keyFile, "utf8"), cert: readFileSync(certFile, "utf8") };
  rmSync(dir, { recursive: true, force: true });
  // Each refuses whoever shows no certificate, and says whose it was.
  const serve = async (name: string) => {
    const tls = { ...pem, ca: pem.cert, requestCert: true };
    const server = createServer(tls, (req, res) => {
      const to = { "/again": feed, "/away": other }[req.url ?? ""];
      if (to !== undefined) {
        res.writeHead(302, { location: `${originOf(to)}/` }).end();
        return;
      }
      const { subject } = (req.socket as TLSSocket).getPeerCertificate();
      res.end(`${name} knows ${subject.CN}`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return server;
  };
  feed = await serve("feed");
  other = await serve("other");
  vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await Promise.all([feed, other].map((server) => new Promise((done) => server.close(done))));
});

const originOf = (server: Server) => `https://feed.test:${(server.address() as AddressInfo).port}`;

it("shows a client certificate to the host it is for and to no other", async () => {
  const send = guardedFetch(undefined, options, pem, loopback);
  const ask = async (url: string) => (await send(url)).text();
  expect(await ask(`${originOf(feed)}/`)).toBe("feed knows feed.test");
  expect(await ask(`${originOf(feed)}/again`)).toBe("feed knows feed.test");
  // The other one takes the certificate too, but is not shown it where a redirect leads there.
  expect(await ask(`${originOf(other)}/`)).toBe("other knows feed.test");
  await expect(ask(`${originOf(feed)}/away`)).rejects.toThrow();
});

it("tells the client that sends nothing of what the connection needed", async () => {
  const base = vi.fn<typeof fetch>(async () => new Response("ok"));
  const guarded = guardedFetch(base, options, {}, loopback);
  await withConnection(guarded, pem)("https://feed.test/", { headers: { accept: "text/xml" } });
  expect(Object.keys(base.mock.calls[0]?.[1] ?? {}).sort()).toEqual([
    "dispatcher",
    "headers",
    "redirect",
    "signal",
  ]);
});

/** Answers by its client where the request goes by one, else by the base fetch. */
const needs: [string, (send: typeof fetch) => GuardedConnectOptions][] = [
  ["the ordinary client", () => ({})],
  ["a client certificate", () => pem],
  ["a client of its own", (send) => ({ client: send })],
];

it.each(needs)("meters what goes through %s, every redirect included", async (_, connect) => {
  const answers = [
    new Response(null, { status: 302, headers: { location: "https://feed.test/next" } }),
    new Response("four"),
  ];
  const metered: string[] = [];
  const ended: (number | undefined)[] = [];
  const guard = {
    ...options,
    metered:
      (send: typeof fetch): typeof fetch =>
      async (input, init) => {
        metered.push(String(input));
        return send(input, init);
      },
    dispatch: async () => (_response?: unknown, bytes?: number) => void ended.push(bytes),
  };
  const send: typeof fetch = async () => answers.shift()!;
  const guarded = guardedFetch(send, guard, {}, loopback);
  const answer = await withConnection(guarded, connect(send))("https://feed.test/");
  expect(await answer.text()).toBe("four");
  expect(metered).toEqual(["https://feed.test/", "https://feed.test/next"]);
  expect(ended).toEqual([0, 4]);
});

/** A slot whose records may be shown no longer than their answer counts as fresh. */
const aged: SlotDescriptor = {
  id: "aged",
  family: "aged",
  kind: "features",
  products: ["signs"],
  modes: ["full"],
  roles: { main: { required: true } },
  shownWhile: "http-fresh",
};

it.each([
  ["the ordinary client", {}],
  ["a client certificate", { auth: { kind: "mtls", cert: "cert", key: "key" } }],
  ["an impersonating client", { impersonate: true }],
] as const)("keeps what the caller laid over its fetch through %s", async (_, more) => {
  const stale = () => new Response("[]", { headers: { age: "3600" } });
  const laid: string[] = [];
  const guarded = guardedFetch(async () => stale(), options, {}, loopback);
  const client: ImpersonationClient = { fetch: async () => stale() };
  const feed = catalogFeed({
    freshnessWindowSec: 900,
    endpoints: {
      main: {
        url: "https://feed.test/x",
        cadenceSec: 300,
        ...("impersonate" in more ? more : {}),
      },
    },
    ...("auth" in more
      ? { auth: more.auth, credentials: { cert: { title: "C" }, key: { title: "K" } } }
      : {}),
  });
  await expect(
    fetchEndpoint(
      feed,
      "main",
      (input, init) => {
        laid.push(String(input));
        return guarded(input, init);
      },
      {
        state: createFetchState(),
        slot: aged,
        credentials: { "xx-test-events.cert": pem.cert, "xx-test-events.key": pem.key },
        impersonation: client,
      },
    ),
  ).rejects.toThrow("HTTP freshness: stale response");
  expect(laid).toEqual(["https://feed.test/x"]);
});
