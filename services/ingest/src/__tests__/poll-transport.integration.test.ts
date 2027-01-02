import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import type { CatalogFeed, ImpersonationClient } from "@openconditions/ingest-framework";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { fetch as undiciFetch } from "undici";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { RunDeps } from "../pipeline/run-types.js";
import { runSource } from "./helpers/authority.js";
import { testFeed } from "./helpers/catalog.js";

const XML = readFileSync(
  new URL(
    "../../../../packages/roads/src/__tests__/fixtures/sevas/restrictions.gml",
    import.meta.url,
  ),
);
const NOW = "2026-11-27T00:00:00.000Z";

let db: TestDatabase;
let server: Server;
let origin: string;
let cert: string;
let key: string;
let asked = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  const dir = mkdtempSync(join(tmpdir(), "poll-transport-"));
  const [keyFile, certFile] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"];
  const names = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  execFileSync("openssl", [...request, ...names, "-keyout", keyFile, "-out", certFile], {
    stdio: "ignore",
  });
  [key, cert] = [readFileSync(keyFile, "utf8"), readFileSync(certFile, "utf8")];
  rmSync(dir, { recursive: true, force: true });
  const tls = { key, cert, ca: cert, requestCert: true, rejectUnauthorized: false };
  server = createServer(tls, (req, res) => {
    asked += 1;
    res.statusCode = (req.socket as TLSSocket).authorized ? 200 : 403;
    res.end(XML);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `https://localhost:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("OPENCONDITIONS_EGRESS_ALLOWED_HOSTS", "localhost");
}, 120_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise((done) => server?.close(done));
  await db?.close();
});

const feedOf = (id: string, more: Partial<CatalogFeed>): CatalogFeed =>
  testFeed({
    id,
    operator: "sevas",
    region: "de",
    country: "DE",
    subdivision: "nw",
    product: "conditions",
    format: "sevas",
    homepage: "https://sevas.example",
    snapshot: { completeness: "complete" },
    freshnessWindowSec: 172800,
    license: "DL-DE-ZERO-2.0",
    licenseUrl: "https://www.govdata.de/dl-de/zero-2-0",
    ...more,
  });

/** A browser-like client that a server answers as it does any other. */
const client: ImpersonationClient = {
  fetch: async () => {
    asked += 1;
    return new Response(XML);
  },
};

const transports: [string, () => [CatalogFeed, Partial<RunDeps>]][] = [
  [
    "the ordinary client",
    () => [
      feedOf("de-nw-plain-conditions", {
        endpoints: { main: { url: "https://api.test/x", cadenceSec: 300 } },
      }),
      {
        fetch: async () => {
          asked += 1;
          return new Response(XML);
        },
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    ],
  ],
  [
    "a client certificate",
    () => [
      feedOf("de-nw-certificate-conditions", {
        endpoints: { main: { url: `${origin}/x`, cadenceSec: 300 } },
        auth: { kind: "mtls", cert: "cert", key: "key", ca: "ca" },
        credentials: { cert: { title: "C" }, key: { title: "K" }, ca: { title: "A" } },
      }),
      {
        credentials: {
          "de-nw-certificate-conditions.cert": cert,
          "de-nw-certificate-conditions.key": key,
          "de-nw-certificate-conditions.ca": cert,
        },
      },
    ],
  ],
  [
    "an impersonating client",
    () => [
      feedOf("de-nw-browser-conditions", {
        endpoints: { main: { url: "https://api.test/x", cadenceSec: 300, impersonate: true } },
      }),
      {
        impersonation: client,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    ],
  ],
];

const poll = (feed: CatalogFeed, deps: Partial<RunDeps>) =>
  runSource(feed, {
    sql: db.sql,
    fetch: undiciFetch as unknown as typeof fetch,
    now: () => NOW,
    ...deps,
  });
const lastAttempt = async ({ id }: CatalogFeed) => {
  const [row] = await db.sql`SELECT requests, received_bytes::int AS bytes, error
    FROM conditions.source_poll_attempt WHERE source = ${id} ORDER BY id DESC LIMIT 1`;
  return row;
};

it.each(transports)("counts what a poll took through %s", async (_, transport) => {
  const [feed, deps] = transport();
  expect(await poll(feed, deps)).toMatchObject({ outcome: "changed" });
  expect(await lastAttempt(feed)).toMatchObject({ requests: 1, bytes: XML.length, error: null });
});

it.each(transports)("ends a poll past its byte limit through %s", async (_, transport) => {
  const [feed, deps] = transport();
  const acquisitionLimits = { requests: 1, bytes: 16, deadlineSec: 10 };
  const { error } = await poll({ ...feed, acquisitionLimits }, deps);
  expect(error).toMatch(/acquisition byte budget exceeded/);
});

it.each(transports)("sends no request past its limit through %s", async (_, transport) => {
  const [feed, deps] = transport();
  const { url } = feed.endpoints["main"]!;
  const main = { urls: [`${url}?part=1`, `${url}?part=2`], cadenceSec: 300 };
  const before = asked;
  const { error } = await poll(
    {
      ...feed,
      endpoints: {
        main: feed.endpoints["main"]!.impersonate ? { ...main, impersonate: true } : main,
      },
      acquisitionLimits: { requests: 1, bytes: 1_000_000, deadlineSec: 10 },
    },
    deps,
  );
  expect(error).toMatch(/acquisition request budget exceeded/);
  // Both are due at once: the refusal of the second can end the first on its way.
  expect(asked - before).toBeLessThanOrEqual(1);
});
