import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { guardedFetch } from "../egress.js";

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
  // Each says who it is and whose certificate came with the connection.
  const serve = async (name: string) => {
    const tls = { ...pem, requestCert: true, rejectUnauthorized: false };
    const server = createServer(tls, (req, res) => {
      const to = { "/again": feed, "/away": other }[req.url ?? ""];
      if (to !== undefined) {
        res.writeHead(302, { location: `${originOf(to)}/` }).end();
        return;
      }
      const { subject } = (req.socket as TLSSocket).getPeerCertificate();
      res.end(`${name} knows ${subject ? subject.CN : "nobody"}`);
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

it.each([
  ["", "feed knows feed.test"],
  ["again", "feed knows feed.test"],
  ["away", "other knows nobody"],
])(
  "shows a client certificate to the host it is for and to no other: /%s",
  async (path, answer) => {
    const send = guardedFetch(undefined, options, pem, loopback);
    expect(await (await send(`${originOf(feed)}/${path}`)).text()).toBe(answer);
  },
);
