import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { registerScope } from "../api/scope.js";
import { registerStatusRoute } from "../status-route.js";
import { createTrustProxy } from "../trust-proxy.js";

const app = { current: Fastify() };
afterEach(() => app.current.close());

async function status(
  assured: boolean,
  standby: boolean,
  handover = true,
  recovering = false,
  halted = false,
) {
  app.current = Fastify();
  registerStatusRoute(app.current, {
    authority: { assured },
    standby: () => standby,
    handover,
    recovering: () => recovering,
    halted: () => halted,
    restricted: () => 7,
  });
  const res = await app.current.inject("/status");
  return [res.statusCode, res.json()];
}

const service = "openconditions-ingest";
/** What every answer says: when a use was last taken away. */
const restricted = 7;

it("fails for a process that should hold its role and cannot be sure of it", async () => {
  expect(await status(true, false)).toEqual([
    200,
    { status: "ok", service, work: "active", restricted },
  ]);
  expect(await status(false, false)).toEqual([
    503,
    { status: "role_lost", service, work: "active", restricted },
  ]);
  expect(await status(false, false, false)).toEqual([
    503,
    { status: "role_lost", service, restricted },
  ]);
});

it("holds for a standby, which waits for the role by design", async () => {
  expect(await status(false, true)).toEqual([
    200,
    { status: "ok", service, work: "standby", restricted },
  ]);
});

it("says that a restored instance is held, which is no failure of its process", async () => {
  expect(await status(true, false, false, true)).toEqual([
    200,
    { status: "ok", service, recovery: "held", restricted },
  ]);
});

it("says that no importer works here, while it goes on serving what is stored", async () => {
  expect(await status(true, false, false, false, true)).toEqual([
    200,
    { status: "ok", service, importers: "halted", restricted },
  ]);
});

it("tells its operator alone which client a request through the proxy counts for", async () => {
  const token = "t".repeat(40);
  const proxy = "172.18.0.2";
  const seenBehind = async (trusted: string | undefined, operator = true) => {
    await app.current.close();
    app.current = Fastify({ trustProxy: createTrustProxy(trusted) });
    registerScope(app.current, token);
    registerStatusRoute(app.current, {
      authority: { assured: true },
      standby: () => false,
      handover: false,
      recovering: () => false,
      halted: () => false,
      restricted: () => 7,
    });
    const res = await app.current.inject({
      url: "/status",
      remoteAddress: proxy,
      headers: {
        // What the client sent, and what the proxy added.
        "x-forwarded-for": "192.0.2.1, 203.0.113.1",
        ...(operator ? { authorization: `Bearer ${token}` } : {}),
      },
    });
    return res.json().client;
  };
  expect(await seenBehind(proxy)).toBe("203.0.113.1");
  expect(await seenBehind(undefined)).toBe(proxy);
  expect(await seenBehind(proxy, false)).toBeUndefined();
});
