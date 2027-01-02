/**
 * What a publisher answers, compressed by a proxy in front of it. Signatures and
 * digests are of the JSON before any content coding, so nothing of them may
 * notice, and no answer may decode to more than its kind may take.
 */
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { InMemoryNonceStore, verifyMessage } from "@openconditions/federation";
import { guardOptionsFromEnv } from "@openconditions/ingest-framework";
import { eraseRecord } from "@openconditions/storage";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { peerFetch } from "../peer-egress.js";
import type { PeerPull } from "../peer-pull.js";
import { situationDraft } from "./ndw-fixtures.js";
import {
  EVENTS,
  introduce,
  Network,
  poll,
  prepare,
  publishCatalogue,
  registry,
  type Service,
  start,
} from "./service-fixtures.integration.js";

const A = "a.example.org";
const B = "b.example.org";

let ahead = 0;
let startAt = 0;
const clock = { now: () => new Date(startAt + ahead * 1000).toISOString() };
let net: Network;
let a: Service;
let b: Service;
let proxy: Server;
/** What the proxy sent, as it was before and after it was compressed. */
let sent: { path: string; status: number; plain: number; wire: number; coding: string }[];
/** Replaces an answer before it is compressed. */
let instead: ((path: string) => Buffer | undefined) | undefined;
/** How the proxy tells a compressed page from the plain one: as Caddy does, or as nginx. */
let tagging: "suffix" | "weak";

/** A proxy that compresses what a client takes compressed, as Caddy's `encode` and nginx's `gzip` do. */
function compressing(port: () => number): Server {
  return createServer((req, res) => {
    const headers = { ...req.headers };
    const held = headers["if-none-match"];
    if (tagging === "suffix" && held) headers["if-none-match"] = held.replace(/-gzip"$/, '"');
    const upstream = httpRequest(
      { host: "127.0.0.1", port: port(), path: req.url, method: req.method, headers },
      (answer) => {
        const chunks: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => chunks.push(chunk));
        answer.on("end", () => {
          const path = (req.url ?? "").split("?")[0] as string;
          const plain = instead?.(path) ?? Buffer.concat(chunks);
          const status = answer.statusCode ?? 502;
          const { "content-length": _length, ...kept } = answer.headers;
          const packed =
            plain.length >= 512 && /\bgzip\b/.test(headers["accept-encoding"] as string);
          const body = packed ? gzipSync(plain) : plain;
          if (packed) {
            Object.assign(kept, { "content-encoding": "gzip", vary: "Accept-Encoding" });
            if (kept.etag)
              kept.etag = tagging === "weak" ? `W/${kept.etag}` : kept.etag.replace(/"$/, '-gzip"');
          }
          sent.push({
            path,
            status,
            plain: plain.length,
            wire: body.length,
            coding: packed ? "gzip" : "",
          });
          res.writeHead(status, { ...kept, "content-length": body.length }).end(body);
        });
      },
    );
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });
}

beforeEach(async () => {
  net = new Network();
  ahead = 0;
  sent = [];
  instead = undefined;
  tagging = "suffix";
  const [pa, pb] = await Promise.all([prepare(A), prepare(B)]);
  startAt = Date.now();
  a = await start(net, pa, [{ id: B, key: pb.key }], clock);
  const receive = [{ source: EVENTS, coverage: { situation: "events" } }];
  b = await start(net, pb, [{ id: A, key: pa.key, over: { receive } }], clock);
  await publishCatalogue(a);
  await introduce(net, [a, b]);
  proxy = compressing(() => net.ports.get(A) as number);
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
}, 120_000);

afterEach(async () => {
  await new Promise((resolve) => proxy.close(resolve));
  for (const service of [a, b]) await service.close();
});

const proxied = (path: string) =>
  `http://127.0.0.1:${(proxy.address() as AddressInfo).port}${path}`;

/** The pull as the service runs it, through the service's own guarded fetch, by way of the proxy. */
function pullThroughProxy(): PeerPull {
  const pull = b.pull(A);
  const send = peerFetch(b.settings, {
    ...guardOptionsFromEnv({}),
    allowedHosts: new Set(["127.0.0.1"]),
  });
  pull.deps.fetchImpl = (input, init) => {
    const { pathname, search } = new URL(String(input));
    return send(proxied(`${pathname}${search}`), init);
  };
  return pull;
}

const shown = async () => {
  const rows = await b.sql<{ id: string }[]>`
    SELECT id FROM conditions.peer_situations(${clock.now()}) ORDER BY id`;
  return rows.map((row) => row.id.split(":").at(-1));
};
const closures = (names: readonly string[]) => ({
  situations: names.map((name) => situationDraft(name, { headline: `closed ${"x".repeat(200)}` })),
});
const warnings = () => b.log.filter((line) => line.startsWith("warn"));

it("carries a whole exchange under its signatures and digests", async () => {
  const names = Array.from({ length: 40 }, (_, i) => `closure${10 + i}`);
  await poll(a, EVENTS, clock.now(), closures(names));
  const pull = pullThroughProxy();
  await b.settle(A, pull);
  expect(await shown()).toEqual(names);

  // Changes, an erasure and a refusal all come the same way.
  await eraseRecord(
    a.sql,
    { class: "situation", id: situationDraft("closure10").id },
    { registry, instanceId: A, now: clock.now() },
  );
  ahead += 130;
  await poll(a, EVENTS, clock.now(), closures(names.slice(1)));
  await b.settle(A, pull);
  expect(await shown()).toEqual(names.slice(1));
  expect(warnings()).toEqual([]);

  const packed = sent.filter((answer) => answer.coding === "gzip");
  // The page of the one erasure is too short to be worth it.
  expect(new Set(packed.map((answer) => answer.path))).toEqual(
    new Set(["/peer/grants", "/peer/checks", "/peer/current", "/peer/events"]),
  );
  expect(sent.some((answer) => answer.path === "/peer/controls")).toBe(true);
  const pages = packed.filter((answer) => answer.path === "/peer/current");
  const total = (of: "plain" | "wire") => pages.reduce((sum, answer) => sum + answer[of], 0);
  expect(total("wire")).toBeLessThan(total("plain") / 4);
});

it("refuses an answer the proxy changed, and one that decodes to more than it may take", async () => {
  await poll(a, EVENTS, clock.now(), closures(["one"]));
  const pull = pullThroughProxy();
  const known = [...b.peers.forExchange("all")][0] as never;
  instead = (path) =>
    path === "/peer/grants" ? Buffer.from(JSON.stringify({ results: "x".repeat(600) })) : undefined;
  await pull.round(known);
  expect(warnings().at(-1)).toContain("does not carry the peer's signature");
  // Fifty megabytes of one letter, which take fifty kilobytes on the way.
  instead = (path) => (path === "/peer/grants" ? Buffer.alloc(50_000_000, "x") : undefined);
  ahead += 600;
  await pull.round(known);
  expect(sent.at(-1)?.wire).toBeLessThan(100_000);
  expect(warnings().at(-1)).toContain("the answer is larger than 4194304 bytes");
  instead = undefined;
  ahead += 600;
  await poll(a, EVENTS, clock.now(), closures(["one"]));
  await b.settle(A, pull);
  expect(await shown()).toEqual(["one"]);
});

it.each(["suffix", "weak"] as const)(
  "answers a reader of the journal that nothing changed, by the tag the proxy gave it (%s)",
  async (style) => {
    tagging = style;
    await poll(a, EVENTS, clock.now(), closures(["one", "two"]));
    const read = async (headers: Record<string, string>) => {
      const res = await fetch(proxied("/peer/outbox"), { headers });
      const body = new Uint8Array(await res.arrayBuffer());
      const verified = await verifyMessage({
        method: "GET",
        url: `https://${A}/peer/outbox`,
        status: res.status,
        isResponse: true,
        request: { method: "GET", url: `https://${A}/peer/outbox`, headers },
        headers: Object.fromEntries(res.headers),
        ...(body.length > 0 ? { body } : {}),
        resolvePublicKey: async (id) => (id === a.key.keyId ? a.key.publicKey : null),
        nonceStore: new InMemoryNonceStore(),
      });
      expect(verified).toMatchObject({ ok: true });
      return { status: res.status, etag: res.headers.get("etag") as string, body };
    };
    // The journal tells of an entry once every older transaction on the server has ended,
    // those of a suite beside this one included.
    const page = await vi.waitFor(
      async () => {
        const told = await read({ "accept-encoding": "gzip" });
        expect(told.status).toBe(200);
        expect(sent.at(-1)).toMatchObject({ coding: "gzip" });
        return told;
      },
      { timeout: 30_000, interval: 250 },
    );
    expect(page.etag).toMatch(style === "weak" ? /^W\/"/ : /-gzip"$/);
    const again = await read({ "accept-encoding": "gzip", "if-none-match": page.etag });
    expect(again).toMatchObject({ status: 304, body: new Uint8Array() });
    // A tag of another page is none of this one.
    const other = await read({ "accept-encoding": "gzip", "if-none-match": 'W/"1.1-0000"' });
    expect(other.status).toBe(200);
  },
  60_000,
);
