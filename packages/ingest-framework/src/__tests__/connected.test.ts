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

const loopbackAddress = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
/** What a client other than undici's own takes of a request. */
const strip = (init?: RequestInit): RequestInit => ({
  ...(init?.method ? { method: init.method } : {}),
  ...(init?.body ? { body: init.body } : {}),
  ...(init?.signal ? { signal: init.signal } : {}),
});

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

  describe.each(["the guard's own client", "another client"])("once %s let it go", (which) => {
    /** Answers `ms` after the whole request has come, as a provider at work does. */
    const answerAfter = (ms: number) => {
      server.removeAllListeners("connection");
      server.on("connection", (socket) => {
        sockets.push(socket);
        socket.on("error", () => {});
        socket.on("data", () => {
          setTimeout(
            () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"),
            ms,
          );
        });
      });
    };
    const client = which === "another client" ? fetch : undefined;
    const sendWith = (timeoutMs: number, sent: () => void) =>
      withConnection(
        guardedFetch(
          client && ((_input, init) => client(loopbackAddress(), strip(init))),
          { ...options, timeoutMs },
          {},
          loopback,
        ),
        { connected: async () => sent },
      );

    it("is ended by its caller no more, and brings its answer", async () => {
      answerAfter(100);
      const caller = new AbortController();
      const send = sendWith(5_000, () => setTimeout(() => caller.abort(new Error("over")), 20));
      const res = await send(address(), { method: "POST", body: "secret", signal: caller.signal });
      expect(caller.signal.aborted).toBe(true);
      expect(await res.text()).toBe("ok");
    });

    it("is still ended by its own time", async () => {
      answerAfter(1_000);
      const send = sendWith(150, () => {});
      await expect(send(address(), { method: "POST", body: "secret" })).rejects.toThrow(
        "timed out after 150ms",
      );
    });
  });

  it("is not asked of a request the meter refuses, whichever client sends", async () => {
    const connected = vi.fn(async () => () => {});
    const over = new Error("budget exceeded");
    const metered = () => (async () => Promise.reject(over)) as typeof fetch;
    for (const client of [undefined, (async () => new Response("ok")) as typeof fetch]) {
      const send = withConnection(guardedFetch(client, { ...options, metered }, {}, loopback), {
        connected,
      });
      await expect(send(address())).rejects.toBe(over);
    }
    expect(connected).not.toHaveBeenCalled();
  });
});
