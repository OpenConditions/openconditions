import { once } from "node:events";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardedFetch, type LookupFn, withConnection } from "../egress.js";

const options = {
  maxBytes: 1_000,
  timeoutMs: 5_000,
  maxRedirects: 3,
  allowedHosts: new Set(["feed.test"]),
};
const loopback: LookupFn = async () => [{ address: "127.0.0.1", family: 4 }];

let server: Server;
let sockets: Socket[];
/** What came on any connection, as it came. */
let received: string;

beforeEach(async () => {
  sockets = [];
  received = "";
  server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on("data", (data) => {
      received += data.toString();
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise((done) => server.close(done));
});

const address = () => `http://feed.test:${(server.address() as AddressInfo).port}/`;

describe("what is told once a connection stands", () => {
  it("is asked before a byte is written, and told as the request goes", async () => {
    const steps: string[] = [];
    const send = withConnection(guardedFetch(undefined, options, {}, loopback), {
      connected: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        steps.push(`connected ${sockets.length}, received ${received.length}`);
        return () => steps.push("sent");
      },
    });
    expect(await (await send(address(), { method: "POST", body: "secret" })).text()).toBe("ok");
    expect(steps).toEqual(["connected 1, received 0", "sent"]);
    expect(received).toContain("secret");
  });

  it("is not asked where the name does not resolve, nobody listens or the gate refuses", async () => {
    const connected = vi.fn(async () => () => {});
    const unresolved = guardedFetch(undefined, options, {}, async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND feed.test"), { code: "ENOTFOUND" });
    });
    await expect(withConnection(unresolved, { connected })(address())).rejects.toThrow("ENOTFOUND");
    const refused = guardedFetch(
      undefined,
      { ...options, dispatch: () => Promise.reject(new Error("paused")) },
      {},
      loopback,
    );
    await expect(withConnection(refused, { connected })(address())).rejects.toThrow("paused");
    const nobody = withConnection(guardedFetch(undefined, options, {}, loopback), { connected });
    await expect(nobody("http://feed.test:1/")).rejects.toThrow();
    expect(connected).not.toHaveBeenCalled();
  });

  it("keeps the request from being sent by its own error", async () => {
    const taken = new Error("somebody else has it");
    const send = withConnection(guardedFetch(undefined, options, {}, loopback), {
      connected: () => Promise.reject(taken),
    });
    await expect(send(address())).rejects.toBe(taken);
    expect(received).toBe("");
  });

  it.each(["the caller gives up", "the server hangs up"])(
    "tells of no request where %s meanwhile",
    async (how) => {
      const caller = new AbortController();
      const sent = vi.fn();
      const send = withConnection(guardedFetch(undefined, options, {}, loopback), {
        connected: async () => {
          if (how === "the caller gives up") caller.abort(new Error("given up"));
          else {
            await vi.waitFor(() => expect(sockets).toHaveLength(1));
            sockets[0]?.destroy();
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
          return sent;
        },
      });
      await expect(send(address(), { signal: caller.signal })).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(sent).not.toHaveBeenCalled();
      expect(received).toBe("");
    },
  );

  it("is asked before another client sends", async () => {
    const steps: string[] = [];
    const client = (async () => {
      steps.push("client");
      return new Response("ok");
    }) as typeof fetch;
    const connected = async () => {
      steps.push("connected");
      return () => steps.push("sent");
    };
    await withConnection(guardedFetch(client, options, {}, loopback), { connected })(address());
    const own = guardedFetch(undefined, options, { client }, loopback);
    await withConnection(own, { connected })("https://feed.test/");
    expect(steps).toEqual(["connected", "sent", "client", "connected", "sent", "client"]);
  });
});
