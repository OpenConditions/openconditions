import Fastify from "fastify";
import { afterEach, expect, it } from "vitest";
import { registerStatusRoute } from "../status-route.js";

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
